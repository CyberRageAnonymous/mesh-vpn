import { describe, expect, it } from "vitest";
import {
  isAllowedUuid,
  makeVlessResponseHeader,
  parseUuidList,
  parseVlessHeader,
  VlessIncompleteHeaderError,
  VlessParseError,
} from "../../src/vless";

function hexToBytes(hex: string): Uint8Array {
  const clean = hex.replace(/\s+/g, "");
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function uuidToBytes(uuid: string): Uint8Array {
  return hexToBytes(uuid.replace(/-/g, ""));
}

function buildHeader(opts: {
  version?: number;
  uuid?: string;
  addons?: Uint8Array;
  command?: number;
  port?: number;
  atyp?: number;
  address?: Uint8Array;
  payload?: Uint8Array;
}): Uint8Array {
  const version = opts.version ?? 0;
  const uuid = uuidToBytes(opts.uuid ?? "11111111-2222-3333-4444-555555555555");
  const addons = opts.addons ?? new Uint8Array([]);
  const command = opts.command ?? 1;
  const port = opts.port ?? 443;
  const atyp = opts.atyp ?? 1;
  const address = opts.address ?? new Uint8Array([1, 1, 1, 1]);
  const payload = opts.payload ?? new Uint8Array([]);

  const out = new Uint8Array(1 + 16 + 1 + addons.length + 1 + 2 + 1 + address.length + payload.length);
  let o = 0;
  out[o++] = version;
  out.set(uuid, o); o += 16;
  out[o++] = addons.length;
  out.set(addons, o); o += addons.length;
  out[o++] = command;
  out[o++] = (port >> 8) & 0xff;
  out[o++] = port & 0xff;
  out[o++] = atyp;
  out.set(address, o); o += address.length;
  out.set(payload, o);
  return out;
}

describe("parseVlessHeader", () => {
  it("parses a valid IPv4 TCP request", () => {
    const payload = new TextEncoder().encode("hello");
    const buf = buildHeader({
      uuid: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
      command: 1,
      port: 443,
      atyp: 1,
      address: new Uint8Array([93, 184, 216, 34]),
      payload,
    });

    const req = parseVlessHeader(buf);
    expect(req.version).toBe(0);
    expect(req.uuid).toBe("aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee");
    expect(req.command).toBe(1);
    expect(req.port).toBe(443);
    expect(req.addressType).toBe(1);
    expect(req.address).toBe("93.184.216.34");
    expect(new TextDecoder().decode(req.payload)).toBe("hello");
  });

  it("parses a valid domain request", () => {
    const domain = new TextEncoder().encode("example.com");
    const addr = new Uint8Array([domain.length, ...domain]);
    const buf = buildHeader({ atyp: 2, address: addr, port: 80 });

    const req = parseVlessHeader(buf);
    expect(req.addressType).toBe(2);
    expect(req.address).toBe("example.com");
    expect(req.port).toBe(80);
  });

  it("parses a valid IPv6 request", () => {
    // 2001:db8::1
    const ip = new Uint8Array(16);
    ip[0] = 0x20; ip[1] = 0x01;
    ip[2] = 0x0d; ip[3] = 0xb8;
    ip[14] = 0x00; ip[15] = 0x01;
    const buf = buildHeader({ atyp: 3, address: ip, port: 8443 });

    const req = parseVlessHeader(buf);
    expect(req.addressType).toBe(3);
    expect(req.address).toBe("2001:db8:0:0:0:0:0:1");
    expect(req.port).toBe(8443);
  });

  it("skips addons bytes", () => {
    const addons = new Uint8Array([0x01, 0x02, 0x03]);
    const buf = buildHeader({ addons, payload: new Uint8Array([9, 8, 7]) });
    const req = parseVlessHeader(buf);
    expect(req.address).toBe("1.1.1.1");
    expect(Array.from(req.payload)).toEqual([9, 8, 7]);
  });

  it("skips maximum-length addons", () => {
    const addons = new Uint8Array(255).fill(0x7f);
    const buf = buildHeader({ addons, payload: new Uint8Array([42]) });
    const req = parseVlessHeader(buf);
    expect(req.headerLength).toBe(1 + 16 + 1 + 255 + 1 + 2 + 1 + 4);
    expect(Array.from(req.payload)).toEqual([42]);
  });

  it("rejects huge addons length with truncated body", () => {
    const buf = buildHeader({ addons: new Uint8Array(255) });
    expect(() => parseVlessHeader(buf.slice(0, 40))).toThrow(VlessParseError);
  });

  it("accepts a large initial payload after a small header", () => {
    const payload = new Uint8Array(16384).fill(0x41);
    const buf = buildHeader({ payload });
    const req = parseVlessHeader(buf);
    expect(req.payload.byteLength).toBe(payload.byteLength);
  });

  it("rejects truncated header", () => {
    expect(() => parseVlessHeader(new Uint8Array([0, 1, 2]))).toThrow(VlessParseError);
  });

  it("rejects bad version", () => {
    const buf = buildHeader({ version: 1 });
    expect(() => parseVlessHeader(buf)).toThrow(/unsupported version/);
  });

  it("rejects bad address type", () => {
    const buf = buildHeader({ atyp: 9 });
    expect(() => parseVlessHeader(buf)).toThrow(/unsupported address type/);
  });

  it("rejects unsupported command", () => {
    const buf = buildHeader({ command: 9 });
    expect(() => parseVlessHeader(buf)).toThrow(/unsupported command/);
  });

  it("rejects invalid port 0", () => {
    const buf = buildHeader({ port: 0 });
    expect(() => parseVlessHeader(buf)).toThrow(/invalid port/);
  });

  it("rejects truncated domain", () => {
    const domain = new TextEncoder().encode("example.com");
    const addr = new Uint8Array([domain.length, ...domain.slice(0, 3)]); // lies about length
    const buf = buildHeader({ atyp: 2, address: addr });
    expect(() => parseVlessHeader(buf)).toThrow(/truncated domain/);
  });

  it("rejects truncated ipv6", () => {
    const buf = buildHeader({ atyp: 3, address: new Uint8Array([1, 2, 3]) });
    expect(() => parseVlessHeader(buf)).toThrow(/truncated ipv6/);
  });

  it("rejects empty domain", () => {
    const buf = buildHeader({ atyp: 2, address: new Uint8Array([0]) });
    expect(() => parseVlessHeader(buf)).toThrow(/empty domain/);
  });

  it("distinguishes split frames from invalid headers", () => {
    const full = buildHeader({
      atyp: 2,
      address: new Uint8Array([11, ...new TextEncoder().encode("example.com")]),
      payload: new Uint8Array([1, 2, 3]),
    });
    for (const cut of [1, 10, 20, 33]) {
      expect(() => parseVlessHeader(full.slice(0, cut))).toThrow(VlessIncompleteHeaderError);
    }
    expect(() => parseVlessHeader(buildHeader({ version: 9 }))).not.toThrow(VlessIncompleteHeaderError);
    expect(() => parseVlessHeader(buildHeader({ command: 9 }))).not.toThrow(VlessIncompleteHeaderError);
    expect(() => parseVlessHeader(buildHeader({ port: 0 }))).not.toThrow(VlessIncompleteHeaderError);
  });
});

describe("uuid helpers", () => {
  it("parses uuid lists", () => {
    const set = parseUuidList("AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE, 11111111-2222-3333-4444-555555555555");
    expect(set.has("aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee")).toBe(true);
    expect(set.has("11111111-2222-3333-4444-555555555555")).toBe(true);
    expect(set.size).toBe(2);
  });

  it("matches allowed uuid case-insensitively", () => {
    const allowed = parseUuidList("aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee");
    expect(isAllowedUuid("AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE", allowed)).toBe(true);
    expect(isAllowedUuid("11111111-2222-3333-4444-555555555555", allowed)).toBe(false);
  });

  it("returns empty set for undefined", () => {
    expect(parseUuidList(undefined).size).toBe(0);
  });
});

describe("makeVlessResponseHeader", () => {
  it("returns version 0 and zero addons length", () => {
    expect(Array.from(makeVlessResponseHeader())).toEqual([0, 0]);
  });
});

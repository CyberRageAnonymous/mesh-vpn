// VLESS request header parsing.
// Spec: version(1) + uuid(16) + addonsLen(1) + addons(addonsLen) + cmd(1) + port(2) + atyp(1) + addr + payload

export type VlessCommand = 1 | 2 | 3; // tcp, udp, mux

export interface VlessRequest {
  version: number;
  uuid: string;
  command: VlessCommand;
  port: number;
  address: string;
  addressType: number;
  // Bytes after the parsed header (first payload chunk).
  payload: Uint8Array;
  // How many bytes the header consumed from the original buffer.
  headerLength: number;
}

export class VlessParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "VlessParseError";
  }
}

// A WebSocket transport can split the VLESS header across frames. Callers
// should buffer another frame before treating a short buffer as a bad request.
export class VlessIncompleteHeaderError extends VlessParseError {
  constructor(message: string) {
    super(message);
    this.name = "VlessIncompleteHeaderError";
  }
}

const MAX_HEADER_SIZE = 8192;

function bytesToUuid(bytes: Uint8Array): string {
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20, 32),
  ].join("-");
}

function normalizeUuid(value: string): string {
  return value.trim().toLowerCase();
}

export function parseUuidList(raw: string | undefined): Set<string> {
  if (!raw) return new Set();
  return new Set(
    raw
      .split(",")
      .map((s) => normalizeUuid(s))
      .filter((s) => s.length > 0),
  );
}

export function isAllowedUuid(uuid: string, allowed: Set<string>): boolean {
  return allowed.has(normalizeUuid(uuid));
}

export function parseVlessHeader(buffer: ArrayBuffer | Uint8Array): VlessRequest {
  const data = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);

  // Smallest possible header: ver + uuid + addonsLen + cmd + port + atyp.
  // The address itself still has to be present, checked per type below.
  if (data.byteLength < 22) {
    throw new VlessIncompleteHeaderError("header too short");
  }

  let offset = 0;
  const version = data[offset];
  offset += 1;

  // VLESS version is 0. I reject anything else so I don't guess.
  if (version !== 0) {
    throw new VlessParseError(`unsupported version ${version}`);
  }

  const uuidBytes = data.slice(offset, offset + 16);
  offset += 16;
  const uuid = bytesToUuid(uuidBytes);

  const addonsLen = data[offset];
  offset += 1;

  const headerSoFar = offset + addonsLen + 1 + 2 + 1; // addons + cmd + port + atyp
  if (data.byteLength < headerSoFar) {
    throw new VlessIncompleteHeaderError("header truncated in addons");
  }
  if (offset + addonsLen > MAX_HEADER_SIZE) {
    throw new VlessParseError("addons too large");
  }
  // Skip addons. Mesh does not use them.
  offset += addonsLen;

  if (offset >= data.byteLength) {
    throw new VlessIncompleteHeaderError("missing command");
  }
  const command = data[offset] as VlessCommand;
  offset += 1;
  if (command !== 1 && command !== 2 && command !== 3) {
    throw new VlessParseError(`unsupported command ${command}`);
  }

  if (offset + 2 > data.byteLength) {
    throw new VlessIncompleteHeaderError("missing port");
  }
  const port = (data[offset] << 8) | data[offset + 1];
  offset += 2;
  if (port < 1 || port > 65535) {
    throw new VlessParseError("invalid port");
  }

  if (offset >= data.byteLength) {
    throw new VlessIncompleteHeaderError("missing address type");
  }
  const addressType = data[offset];
  offset += 1;

  let address = "";
  if (addressType === 1) {
    // IPv4
    if (offset + 4 > data.byteLength) {
      throw new VlessIncompleteHeaderError("truncated ipv4 address");
    }
    address = Array.from(data.slice(offset, offset + 4)).join(".");
    offset += 4;
  } else if (addressType === 2) {
    // Domain: length-prefixed
    if (offset >= data.byteLength) {
      throw new VlessIncompleteHeaderError("missing domain length");
    }
    const domainLen = data[offset];
    offset += 1;
    if (domainLen < 1) {
      throw new VlessParseError("empty domain");
    }
    if (offset + domainLen > data.byteLength) {
      throw new VlessIncompleteHeaderError("truncated domain");
    }
    address = new TextDecoder().decode(data.slice(offset, offset + domainLen));
    offset += domainLen;
  } else if (addressType === 3) {
    // IPv6: 16 bytes
    if (offset + 16 > data.byteLength) {
      throw new VlessIncompleteHeaderError("truncated ipv6 address");
    }
    const parts: string[] = [];
    for (let i = 0; i < 16; i += 2) {
      const value = (data[offset + i] << 8) | data[offset + i + 1];
      parts.push(value.toString(16));
    }
    address = parts.join(":");
    offset += 16;
  } else {
    throw new VlessParseError(`unsupported address type ${addressType}`);
  }

  if (offset > MAX_HEADER_SIZE) {
    throw new VlessParseError("header too large");
  }

  const payload = data.slice(offset);
  return {
    version,
    uuid,
    command,
    port,
    address,
    addressType,
    payload,
    headerLength: offset,
  };
}

export function makeVlessResponseHeader(): Uint8Array {
  // version 0, addons length 0
  return new Uint8Array([0, 0]);
}

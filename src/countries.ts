// I map Cloudflare colo codes and raw country codes to something the UI
// can show. Everything stays offline: no lookup services, no network.

import type { WarpCountry } from "./types";

// Ordered list for the built-in WARP exit picker. NL/GB/FI/US use NAT64,
// IR uses plain MASQUE (exits in Iran) and the rest use the Psiphon helper.
export const WARP_COUNTRIES: WarpCountry[] = [
  "NL", "GB", "FI", "US", "IR",
  "DE", "FR", "SE", "PL", "ES", "IT", "AT", "CH", "BE", "CZ", "DK", "NO",
  "RO", "IE", "LT", "RS", "CA", "AU", "SG", "JP", "IN", "ID",
];
export const WARP_COUNTRY_ERROR = `WARP exit country must be one of ${WARP_COUNTRIES.join(", ")}.`;

const CC_RE = /^[A-Z]{2}$/;

let displayNames: Intl.DisplayNames | null = null;

export function isCountryCode(code: unknown): code is string {
  return typeof code === "string" && CC_RE.test(code) && code !== "XX";
}

export function countryName(code: string | null | undefined): string | null {
  if (!isCountryCode(code)) return null;
  try {
    displayNames ??= new Intl.DisplayNames(["en"], { type: "region" });
    return displayNames.of(code) ?? code;
  } catch {
    return code;
  }
}

// Common Cloudflare data-center cities to ISO alpha-2. Anything I don't
// know stays null and the UI falls back to showing the colo itself.
const COLO_TO_CC: Record<string, string> = {
  // Germany
  FRA: "DE", MUC: "DE", DUS: "DE", BER: "DE", HAM: "DE",
  // United Kingdom
  LHR: "GB", MAN: "GB", EDI: "GB", BHX: "GB",
  // Western Europe
  AMS: "NL", CDG: "FR", MRS: "FR", LYS: "FR",
  BRU: "BE", ANR: "BE", LGG: "BE",
  MAD: "ES", BCN: "ES", LIS: "PT",
  MXP: "IT", FCO: "IT", BLQ: "IT",
  ZRH: "CH", GVA: "CH", VIE: "AT", PRG: "CZ",
  WAW: "PL", KRK: "PL", BUD: "HU", OTP: "RO", BUH: "RO", SOF: "BG",
  DUB: "IE", BEG: "RS",
  // Middle East / Gulf
  IST: "TR", SAW: "TR", DXB: "AE", DOH: "QA", RUH: "SA", JED: "SA",
  KWI: "KW", BAH: "BH", MCT: "OM", TLV: "IL",
  // Africa
  CAI: "EG", CMN: "MA", JNB: "ZA", CPT: "ZA", LOS: "NG", NBO: "KE",
  ACC: "GH", ADD: "ET",
  // Caucasus / Eastern Europe
  TBS: "GE", EVN: "AM", BAK: "AZ", KBP: "UA", MSQ: "BY",
  LED: "RU", SVO: "RU", DME: "RU",
  // Nordics & Baltics
  HEL: "FI", ARN: "SE", OSL: "NO", CPH: "DK", KEF: "IS", REY: "IS",
  TLL: "EE", RIX: "LV", VNO: "LT",
  // South & Southeast Asia
  BOM: "IN", DEL: "IN", MAA: "IN", BLR: "IN", CCU: "IN", HYD: "IN",
  AMD: "IN", COK: "IN",
  SIN: "SG", KUL: "MY", BKK: "TH", CNX: "TH",
  HKG: "HK", TPE: "TW", KHH: "TW",
  MNL: "PH", CEB: "PH", CGK: "ID", DPS: "ID", SGN: "VN", HAN: "VN",
  // East Asia
  NRT: "JP", HND: "JP", KIX: "JP", FUK: "JP", ICN: "KR",
  PEK: "CN", PVG: "CN", CAN: "CN", SZX: "CN",
  // Oceania
  SYD: "AU", MEL: "AU", BNE: "AU", PER: "AU", ADL: "AU", AKL: "NZ",
  // Americas
  YYZ: "CA", YVR: "CA", YUL: "CA", YOW: "CA", YYC: "CA",
  IAD: "US", EWR: "US", JFK: "US", ORD: "US", LAX: "US", SJC: "US",
  SFO: "US", SEA: "US", DFW: "US", ATL: "US", MIA: "US", BOS: "US",
  IAH: "US", DEN: "US", PHX: "US", CLT: "US", LAS: "US", MSP: "US",
  DTW: "US",
  MEX: "MX", GRU: "BR", GIG: "BR", CGH: "BR", EZE: "AR", SCL: "CL",
  BOG: "CO", MDE: "CO", LIM: "PE", PTY: "PA",
};

export function countryFromColo(colo: string | null | undefined): string | null {
  if (typeof colo !== "string" || !/^[A-Za-z]{3}$/.test(colo)) return null;
  return COLO_TO_CC[colo.toUpperCase()] ?? null;
}

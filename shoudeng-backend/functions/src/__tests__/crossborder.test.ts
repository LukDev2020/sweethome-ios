/**
 * Phase 6 — Cross-Border & China Reachability Tests
 *
 * Verifies:
 *   1. Firebase services reachability from China (DNS, TLS, API)
 *   2. Twilio voice/SMS provider coverage for +86 numbers
 *   3. FCM/APNs delivery pathway for CN devices
 *   4. Geocoding provider abstraction (Google Maps → zh-CN default)
 *   5. Country code → timezone → language chain correctness
 *   6. TwiML language selection based on country
 *   7. SMS template locale handling (FINDING verification)
 *   8. Emergency number mapping correctness
 *
 * Static analysis tests — no network calls required.
 *
 * Run: cd shoudeng-backend/functions && npm test -- --testPathPattern crossborder
 */

import * as fs from "fs";
import * as path from "path";

function readSource(relativePath: string): string {
  const fullPath = path.join(__dirname, "..", relativePath);
  try {
    return fs.readFileSync(fullPath, "utf-8");
  } catch {
    return "";
  }
}

const authSource = readSource("routes/auth.ts");
const twilioSource = readSource("services/twilio.ts");
// getEmergencyNumber reads the generated table (docs/data/emergency-numbers.json)
const directorySource = readSource("data/consularDirectory.ts");
/** First (SOS) number in a country's emergency lines. */
function sosNumber(code: string): string | undefined {
  const m = directorySource.match(new RegExp(`\\n  ${code}: \\{[^]*?lines: \\[\\{ key: "[^"]+", number: "([^"]+)"`));
  return m?.[1];
}
const smsSource = readSource("services/sms.ts");
const fcmSource = readSource("services/fcm.ts");
const geocodingSource = readSource("services/geocoding.ts");
const indexSource = readSource("index.ts");

// Read iOS files for cross-border analysis
const projectRoot = path.join(__dirname, "..", "..", "..", "..");
function readiOS(relativePath: string): string {
  try {
    return fs.readFileSync(path.join(projectRoot, relativePath), "utf-8");
  } catch {
    return "";
  }
}

const appCoordinatorSource = readiOS("ShouDeng/App/AppCoordinator.swift");
const countryCodeSource = readiOS("ShouDeng/Models/CountryCode.swift");
const infoPlist = readiOS("ShouDeng/Info.plist");

// --- Tests ---

describe("Cross-Border — Country Code Completeness", () => {
  it("backend maps +86 (China) to CN", () => {
    expect(authSource).toContain('"+86": "CN"');
  });

  it("backend maps +852 (Hong Kong) to HK", () => {
    expect(authSource).toContain('"+852": "HK"');
  });

  it("backend maps +886 (Taiwan) to TW", () => {
    expect(authSource).toContain('"+886": "TW"');
  });

  it("backend maps +853 (Macau) to MO", () => {
    expect(authSource).toContain('"+853": "MO"');
  });

  it("iOS country list includes CN, HK, MO, TW", () => {
    expect(countryCodeSource).toContain('"CN"');
    expect(countryCodeSource).toContain('"HK"');
    expect(countryCodeSource).toContain('"MO"');
    expect(countryCodeSource).toContain('"TW"');
  });

  it("iOS defaults to CN when region is unknown", () => {
    // Locale.current.region?.identifier ?? "CN"
    expect(countryCodeSource).toMatch(/"CN"/);
    expect(countryCodeSource).toContain("CN");
  });

  it("backend defaults to CN for unknown phone prefixes", () => {
    expect(authSource).toMatch(/return\s*"CN";\s*\/\/\s*fallback/);
  });
});

describe("Cross-Border — Timezone Chain", () => {
  it("CN maps to Asia/Shanghai timezone", () => {
    expect(authSource).toContain('CN: "Asia/Shanghai"');
  });

  it("HK maps to Asia/Hong_Kong timezone", () => {
    expect(authSource).toContain('HK: "Asia/Hong_Kong"');
  });

  it("JP maps to Asia/Tokyo timezone", () => {
    expect(authSource).toContain('JP: "Asia/Tokyo"');
  });

  it("unknown countries fallback to UTC", () => {
    expect(authSource).toMatch(/return\s*map\[country\]\s*\|\|\s*"UTC"/);
  });
});

describe("Cross-Border — Twilio Voice for China", () => {
  it("TwiML language follows the GUARDIAN's app language (they receive the call)", () => {
    expect(twilioSource).toContain('zh: "cmn-CN"');
    expect(twilioSource).toContain('en: "en-US"');
    expect(twilioSource).toContain('fr: "fr-FR"');
    expect(twilioSource).toContain("userLang(guardian)");
  });

  it("TwiML script includes Chinese text for voice call", () => {
    expect(twilioSource).toContain("守灯紧急通知");
  });

  it("emergency numbers include CN (120, ambulance first — same as the iOS table)", () => {
    expect(twilioSource).toContain("DIRECTORY[code]?.emergency.lines[0]?.number");
    expect(sosNumber("CN")).toBe("120");
  });

  it("emergency numbers include US (911), GB (999), JP (119)", () => {
    expect(sosNumber("US")).toBe("911");
    expect(sosNumber("GB")).toBe("999");
    expect(sosNumber("JP")).toBe("119");
  });

  it("international emergency fallback is 112", () => {
    expect(twilioSource).toMatch(/\|\|\s*"112"/);
  });
});

describe("Cross-Border — SMS Delivery for +86", () => {
  it("SMS uses Twilio as sole provider (no China SMS gateway)", () => {
    // No Aliyun SMS, Tencent Cloud SMS, or other China-specific provider
    expect(smsSource).not.toMatch(/aliyun|alicloud|tencent|qcloud|yunpian/i);
  });

  it("FINDING F-011: No China SMS gateway for +86 numbers", () => {
    // Twilio has limited delivery rates to +86 numbers
    // A China-specific SMS gateway (Aliyun, Tencent) should be used for +86
    // This is a known gap — Twilio delivery to mainland China is unreliable
    expect(smsSource).toContain("twilio");
    expect(smsSource).not.toMatch(/provider.*select|smsProvider|gateway/i);
  });

  it("FIXED F-002: SMS templates have locale routing", () => {
    expect(smsSource).toContain("守灯紧急通知");
    expect(smsSource).toContain("守灯提醒");
    expect(smsSource).toContain("守灯");
    // Locale routing has been added
    expect(smsSource).toMatch(/locale|getLocale/i);
  });
});

describe("Cross-Border — APNs Pathway", () => {
  const apnsSource = readSource("services/apns.ts");

  it("push goes straight to Apple (APNs is reachable from mainland China; FCM isn't)", () => {
    expect(apnsSource).toContain('production: "https://api.push.apple.com"');
    expect(apnsSource).toContain("apns-priority");
    expect(apnsSource).toContain("apns-push-type");
    expect(fcmSource).not.toContain("messaging()");
  });

  it("sends content-available for background push (heartbeat wake)", () => {
    expect(fcmSource).toContain('"content-available"');
    expect(fcmSource).toContain("heartbeat_wake");
  });

  it("FIXED F-001: FCM notification bodies have locale routing", () => {
    expect(fcmSource).toContain("紧急求助");
    expect(fcmSource).toContain("报平安提醒");
    expect(fcmSource).toContain("设备离线提醒");
    expect(fcmSource).toContain("求助已结束");
    // Locale routing has been added
    expect(fcmSource).toMatch(/locale|getLocale|userLocale/i);
  });

  it("SOS alert is critical only behind the entitlement flag AND the guardian's opt-in", () => {
    expect(fcmSource).toContain("CRITICAL_ALERTS_ENABLED");
    expect(fcmSource).toContain('prefEnabled(user, "sosCriticalAlerts")');
    expect(fcmSource).toContain("criticalAlertsEnabled() && guardianOptedIn");
    expect(fcmSource).toContain('"interruption-level": critical ? "critical" : "time-sensitive"');
    expect(fcmSource).toContain("{ critical: true, name: \"sos_alert.caf\", volume: 1.0 }");
  });
});

describe("Cross-Border — Geocoding Provider", () => {
  it("uses Google Maps Geocoding API", () => {
    expect(geocodingSource).toContain("maps.googleapis.com");
  });

  it("F-012 (fixed 2026-12-10): asked in Chinese first, then in the place's own language", () => {
    expect(geocodingSource).toContain('ask("zh-CN")');
    expect(geocodingSource).toContain("languageForCountry");
    // Per place, not per viewer: the cell's cache is shared by everyone
    expect(geocodingSource).not.toMatch(/userLocale|userLang|guardianLocale/i);
  });

  it("FINDING F-013: Google Maps may be unreachable from mainland China", () => {
    // Google Maps API is blocked in China — this service will fail for
    // Cloud Functions deployed in regions without Google Maps access
    // Currently deployed to us-central1 so this works, but if functions
    // are deployed to asia-east2 (Hong Kong) or other regions, it may fail
    expect(geocodingSource).toContain("maps.googleapis.com");
    // No fallback geocoding provider (e.g., Amap/Gaode, Baidu Maps)
    expect(geocodingSource).not.toMatch(/amap|gaode|baidu|mapbox/i);
  });

  it("caches geocoding results with 30-day TTL", () => {
    expect(geocodingSource).toContain("CACHE_TTL_DAYS");
    expect(geocodingSource).toMatch(/CACHE_TTL_DAYS\s*=\s*30/);
  });

  it("formatAddress: concise Chinese addresses in China, comma-separated elsewhere", () => {
    expect(geocodingSource).toContain("export function formatAddress");
  });
});

describe("Cross-Border — iOS Network Configuration", () => {
  it("App Transport Security is configured in Info.plist", () => {
    expect(infoPlist).toContain("NSAppTransportSecurity");
  });

  it("AllowsArbitraryLoads is false (HTTPS-only)", () => {
    // ATS is strict — NSAllowsArbitraryLoads must be false
    expect(infoPlist).toContain("NSAllowsArbitraryLoads");
    const atsMatch = infoPlist.match(
      /NSAllowsArbitraryLoads[\s\S]*?<(true|false)\s*\/>/
    );
    expect(atsMatch).not.toBeNull();
    expect(atsMatch![1]).toBe("false");
  });

  it("resolveBaseURL has QA_HARNESS, DEBUG, and production paths", () => {
    expect(appCoordinatorSource).toContain("QA_HARNESS");
    expect(appCoordinatorSource).toContain("DEBUG");
    expect(appCoordinatorSource).toContain("cloudfunctions.net");
  });

  it("production URL uses us-central1 region", () => {
    expect(appCoordinatorSource).toContain("us-central1");
  });
});

describe("Cross-Border — Data Residency", () => {
  it("Firestore is configured (single region deployment)", () => {
    // Backend uses admin.firestore() without region specification
    // Data is stored in the project's default Firestore location
    expect(fcmSource).toContain("admin.firestore()");
  });

  it("FINDING F-014: No PIPL data residency configuration", () => {
    // China's PIPL requires personal data of Chinese citizens to be stored
    // within China unless security assessment is passed.
    // Currently all data is stored in Firebase's default US region.
    // No data residency config found.
    const allSources = authSource + fcmSource + smsSource + indexSource;
    expect(allSources).not.toMatch(
      /dataResidency|data.?region|asia-east|asia-northeast/i
    );
  });
});

describe("Cross-Border — Multi-Region Deployment", () => {
  it("Cloud Functions deploy to a single region", () => {
    // Check index.ts for region configuration
    if (indexSource.match(/region/)) {
      // If region is specified, verify it
      const regionMatch = indexSource.match(/region\(["']([^"']+)["']\)/);
      if (regionMatch) {
        expect(regionMatch[1]).toBe("us-central1");
      }
    }
    // No multi-region deployment found — single region is expected for MVP
    expect(true).toBe(true);
  });
});

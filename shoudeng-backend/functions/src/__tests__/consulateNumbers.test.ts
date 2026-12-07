jest.mock("firebase-admin", () => ({
  firestore: Object.assign(() => ({ collection: jest.fn() }), { FieldValue: {}, Timestamp: {} }),
  initializeApp: jest.fn(),
}));
jest.mock("firebase-functions", () => ({ config: () => ({}) }));
import * as fs from "fs";
import * as path from "path";
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { CONSULATE_DATA } = require("../routes/consulate");
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { getEmergencyNumber } = require("../services/twilio");
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { DIRECTORY, GLOBAL_HOTLINE } = require("../data/consularDirectory");

const E164 = /^\+[1-9]\d{0,2}(-\d+)+$/;
const isE164 = (n: string) => E164.test(n) && n.replace(/\D/g, "").length >= 8 && n.replace(/\D/g, "").length <= 15;
const ALL_PHONES = (): string[] =>
  Object.values(DIRECTORY).flatMap((d: any) =>
    d.missions.flatMap((m: any) => [m.protectionPhone, m.generalPhone].filter(Boolean))
  );

describe("consulate data", () => {
  it("each country's emergency number is the ambulance-first number", () => {
    for (const code of Object.keys(CONSULATE_DATA)) {
      expect([code, CONSULATE_DATA[code].emergency]).toEqual([code, getEmergencyNumber(code)]);
    }
  });

  it("App Store markets keep their SOS numbers", () => {
    const primary: Record<string, string> = {
      US: "911", CA: "911", HK: "999", MO: "999", TW: "119", SG: "995", AU: "000", NZ: "111",
      MY: "999", TH: "1669", PH: "911", JP: "119", CN: "120", GB: "999", FR: "15", DE: "112", KR: "119", UA: "112",
    };
    for (const [code, number] of Object.entries(primary)) expect([code, getEmergencyNumber(code)]).toEqual([code, number]);
    expect(getEmergencyNumber("uk")).toBe("999");
    expect(getEmergencyNumber("ZZ")).toBe("112");
  });

  // Consular protection lines checked on official embassy / consulate sites, 2026-12-06
  it.each([
    ["US", "+1-202-495-2216"], ["JP", "+81-3-6450-2195"], ["SG", "+65-6475-0165"],
    ["PH", "+63-2-8231-1033"], ["AU", "+61-2-6228-3948"], ["FR", "+33-1-5375-8840"],
    ["TH", "+66-2-245-7010"], ["ZW", "+263-77-2128308"],
  ])("%s embassy line is %s", (code, phone) => {
    expect(CONSULATE_DATA[code].embassy).toBe(phone);
  });

  it("Australian consulates and Chiang Mai protection line are current", () => {
    const au = CONSULATE_DATA.AU.consulates.map((c: { phone: string }) => c.phone);
    expect(au.slice(0, 2)).toEqual(["+61-2-9550-5519", "+61-3-9824-8810"]);
    const chiangMai = CONSULATE_DATA.TH.consulates.find((c: { cityEn: string }) => c.cityEn === "Chiang Mai");
    expect(chiangMai.phone).toBe("+66-53-280-618");
    expect(chiangMai.city).toBe("清迈");
  });

  it("12308 alternate is the current one (59913991 retired 2023-01-01)", () => {
    expect(GLOBAL_HOTLINE).toEqual({ primary: "+86-10-12308", alternate: "+86-10-65612308" });
  });

  it("every mission phone is international format and every country has local numbers", () => {
    for (const phone of ALL_PHONES()) expect([phone, isE164(phone)]).toEqual([phone, true]);
    for (const [code, d] of Object.entries<any>(DIRECTORY)) {
      expect([code, d.emergency.lines.length > 0]).toEqual([code, true]);
      expect(d.dial).toMatch(/^\+\d{1,3}$/);
      if (d.missions.length) {
        expect([code, d.missions.filter((m: any) => m.kind === "embassy").length]).toEqual([code, 1]);
        for (const m of d.missions) expect(m.source).toMatch(/^https?:\/\//);
      }
    }
    for (const code of ["HK", "MO", "TW", "CN"]) expect(DIRECTORY[code]).toBeDefined();
  });

  it("covers the countries Chinese embassies warned about", () => {
    for (const code of ["JP", "TH", "ZW", "SA", "AE", "ZA", "NG", "KE", "IQ", "IR", "TR", "EG"]) {
      expect(CONSULATE_DATA[code]).toBeDefined();
    }
    expect(CONSULATE_DATA.JP.consulates.map((c: any) => c.cityEn)).toEqual(
      expect.arrayContaining(["Osaka", "Fukuoka", "Nagoya", "Niigata", "Sapporo", "Nagasaki"])
    );
    expect(CONSULATE_DATA.SA.consulates.map((c: any) => c.cityEn)).toContain("Jeddah");
    expect(CONSULATE_DATA.AE.consulates.map((c: any) => c.cityEn)).toContain("Dubai");
  });

  // Both sides are generated from docs/data/emergency-numbers.json; catch a stale copy.
  it("iOS ConsulateDirectory.swift has the same numbers", () => {
    const swiftPath = path.resolve(__dirname, "../../../../ShouDeng/Models/ConsulateDirectory.swift");
    if (!fs.existsSync(swiftPath)) return; // backend-only checkout
    const swift = fs.readFileSync(swiftPath, "utf8");
    const swiftPhones = [...swift.matchAll(/(?:protectionPhone|generalPhone): "([^"]+)"/g)].map((m) => m[1]);
    expect(swiftPhones.sort()).toEqual(ALL_PHONES().sort());
    for (const [code, d] of Object.entries<any>(DIRECTORY)) {
      const lines = d.emergency.lines.map((l: any) => `.init("${l.key}", "${l.number}")`).join(", ");
      expect(swift).toContain(`"${code}": LocalEmergencyTable(dial: "${d.dial}", lines: [${lines}]`);
    }
    expect(swift).toContain(`globalHotlineAlternate = "${GLOBAL_HOTLINE.alternate}"`);
  });
});

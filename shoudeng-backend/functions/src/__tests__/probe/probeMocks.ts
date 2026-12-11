/**
 * Shared by the probe suites (jest.mock calls stay in each test file, which jest hoists).
 * Offline: every outbound fetch answers an empty 200.
 */
export function quietOffline() {
  (global as any).fetch = jest.fn(async () => ({ ok: true, status: 200, json: async () => ({}), text: async () => "{}", headers: new Map() }));
  for (const m of ["log", "info", "warn", "error"] as const) jest.spyOn(console, m).mockImplementation(() => undefined);
}

export interface Finding {
  kind: string;
  method: string;
  path: string;
  caller: string;
  request: string;
  status: number;
  detail: string;
}

export function report(file: string, findings: Finding[]) {
  require("fs").writeFileSync(file, JSON.stringify(findings, null, 1));
}

/**
 * The `api` function runs on Cloud Functions gen 2 (Cloud Run): one instance serves
 * up to 80 requests at once. This suite pins the deploy options the shipped apps and
 * the capacity plan depend on (.claude/audit-2026-12-05/concurrency.md A1), the
 * cold-start laziness (A3), and the module-level caches that had to become safe for
 * concurrent requests (docs/ops/GEN2-MIGRATION.md, "Concurrency rules").
 */
jest.mock("firebase-admin", () => require("./helpers/fakeAdmin").fakeAdminModule);
jest.mock("firebase-admin/firestore", () => require("./helpers/fakeAdmin").fakeFirestoreSubmodule);

const mockLoaded = { bigquery: 0, appStore: 0, bigQueryClients: 0 };
jest.mock("@google-cloud/bigquery", () => {
  mockLoaded.bigquery++;
  return {
    BigQuery: jest.fn().mockImplementation(() => {
      mockLoaded.bigQueryClients++;
      return {
        query: jest.fn(async () => [[]]),
        createQueryJob: jest.fn(async () => [{ getQueryResults: async () => [[]] }]),
        dataset: () => ({ table: () => ({ insert: jest.fn(async () => undefined) }) }),
      };
    }),
  };
});
jest.mock("@apple/app-store-server-library", () => {
  mockLoaded.appStore++;
  return jest.requireActual("@apple/app-store-server-library");
});

import request from "supertest";
import { resetFakeAdmin, tokenFor } from "./helpers/fakeAdmin";
import { app } from "../app";
import * as bq from "../services/bigqueryClient";

// What the Express app loaded at import (= an api instance's cold start)
const loadedAtColdStart = { ...mockLoaded };

const endpointOf = (fn: unknown) => (fn as { __endpoint: Record<string, any> }).__endpoint;

describe("api is a gen-2 HTTPS function", () => {
  const prev = { target: process.env.FUNCTION_TARGET, project: process.env.GCLOUD_PROJECT };
  afterAll(() => {
    if (prev.target === undefined) delete process.env.FUNCTION_TARGET; else process.env.FUNCTION_TARGET = prev.target;
    if (prev.project === undefined) delete process.env.GCLOUD_PROJECT; else process.env.GCLOUD_PROJECT = prev.project;
  });

  it("keeps the name `api` (the URL the shipped apps call) with the capacity options", () => {
    process.env.GCLOUD_PROJECT = "demo-test";
    jest.isolateModules(() => {
      const index = require("../index");
      const ep = endpointOf(index.api);
      expect(ep.platform).toBe("gcfv2");
      expect(ep.region).toEqual(["us-central1"]);
      expect(ep.httpsTrigger).toEqual({ invoker: ["public"] });
      expect(ep.concurrency).toBe(80);
      expect(ep.cpu).toBe(1);
      expect(ep.availableMemoryMb).toBe(1024);
      expect(ep.minInstances).toBe(2);
      expect(ep.timeoutSeconds).toBe(60);
      // A deploy-time param (functions/.env API_MAX_INSTANCES), default 100
      const { API_MAX_INSTANCES } = require("../config/params");
      expect(ep.maxInstances).toBe(API_MAX_INSTANCES);
      expect(API_MAX_INSTANCES.name).toBe("API_MAX_INSTANCES");
      expect(API_MAX_INSTANCES.options?.default).toBe(100);
    });
  });

  it("every other export is still there", () => {
    process.env.GCLOUD_PROJECT = "demo-test";
    jest.isolateModules(() => {
      const index = require("../index");
      expect(Object.keys(index)).toEqual(expect.arrayContaining([
        "advanceEscalations", "api", "checkCheckinOverdue", "checkHeartbeatMissing", "checkHomeTimerExpiry",
        "checkSilentAlarms", "computeIntegrityProof", "onSOSCreated", "ttlCleanup",
      ]));
    });
  });

  it("a trigger instance (FUNCTION_TARGET=onSOSCreated) does not load the Express app", () => {
    process.env.GCLOUD_PROJECT = "demo-test";
    process.env.FUNCTION_TARGET = "onSOSCreated";
    let appLoaded = false;
    jest.isolateModules(() => {
      jest.doMock("../app", () => { appLoaded = true; return { app: () => undefined }; });
      require("../index");
    });
    expect(appLoaded).toBe(false);
    process.env.FUNCTION_TARGET = "api";
    jest.isolateModules(() => {
      jest.doMock("../app", () => { appLoaded = true; return { app: () => undefined }; });
      require("../index");
    });
    expect(appLoaded).toBe(true);
  });
});

describe("cold start: heavy libraries load on first use", () => {
  beforeEach(() => resetFakeAdmin());

  it("loading the app loads neither BigQuery nor the App Store library; using them loads each once", async () => {
    expect(loadedAtColdStart.bigquery).toBe(0);
    expect(loadedAtColdStart.appStore).toBe(0);

    // Lazy routers still route
    expect((await request(app).get("/v1/payment/plans")).status).toBe(200);
    expect((await request(app).post("/v1/evidence/generate").send({})).status).toBe(401);
    expect((await request(app).get("/v1/incident-reports")).status).toBe(401);
    expect(mockLoaded.appStore).toBe(0); // only verifying a purchase needs it

    // services/bigquery and services/accountData share one client, built on first use
    const before = mockLoaded.bigQueryClients;
    bq.bigquery.dataset("shoudeng");
    bq.bigQueryClient();
    bq.bigquery.dataset("shoudeng");
    expect(mockLoaded.bigquery).toBeLessThanOrEqual(1);
    expect(mockLoaded.bigQueryClients - before).toBeLessThanOrEqual(1);
    expect(mockLoaded.bigQueryClients).toBe(1);
  });
});

describe("BigQuery in the local emulator", () => {
  it("a demo project never reaches bigquery.googleapis.com", async () => {
    const env = { FUNCTIONS_EMULATOR: "true", GCLOUD_PROJECT: "demo-loadtest" } as NodeJS.ProcessEnv;
    expect(bq.isOfflineEmulator(env)).toBe(true);
    expect(bq.isOfflineEmulator({ ...env, GCLOUD_PROJECT: "sweethome-b4e82" })).toBe(false);
    expect(bq.isOfflineEmulator({ ...env, FUNCTIONS_EMULATOR: undefined })).toBe(false);
    expect(bq.isOfflineEmulator({ ...env, BIGQUERY_EMULATOR_HOST: "http://127.0.0.1:9050" })).toBe(false);

    const saved = { e: process.env.FUNCTIONS_EMULATOR, p: process.env.GCLOUD_PROJECT };
    Object.assign(process.env, env);
    const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
    bq.__resetBigQueryClientForTests();
    const clientsBefore = mockLoaded.bigQueryClients;
    try {
      await expect(bq.bigquery.dataset("shoudeng").table("checkins").insert([{ a: 1 }])).resolves.toBeDefined();
      await expect(bq.bigquery.query({ query: "SELECT 1" })).resolves.toEqual([[]]);
      expect(mockLoaded.bigQueryClients).toBe(clientsBefore); // the library's client was never built
    } finally {
      warn.mockRestore();
      bq.__resetBigQueryClientForTests();
      if (saved.e === undefined) delete process.env.FUNCTIONS_EMULATOR; else process.env.FUNCTIONS_EMULATOR = saved.e;
      if (saved.p === undefined) delete process.env.GCLOUD_PROJECT; else process.env.GCLOUD_PROJECT = saved.p;
    }
  });
});

describe("module caches under concurrent requests", () => {
  beforeEach(() => resetFakeAdmin());

  it("nearby alerts: requests that miss the cache together share one upstream lookup", async () => {
    // services/nearbyAlerts.ts cachedNearbyAlerts: instance memory → shared nearby_cache → upstream.
    // Upstream is stubbed at fetch (nothing leaves the process) and held until every request is in.
    const { clearGdacsCache, clearNearbyMemoryCache } = jest.requireActual("../services/nearbyAlerts");
    clearGdacsCache();
    clearNearbyMemoryCache();
    const savedFetch = globalThis.fetch;
    const savedKey = process.env.TOMTOM_API_KEY;
    delete process.env.TOMTOM_API_KEY;
    const urls: string[] = [];
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => { release = r; });
    globalThis.fetch = (async (url: string) => {
      urls.push(String(url));
      await gate;
      return { ok: true, status: 200, json: async () => (String(url).includes("police.uk") ? [] : { features: [] }) };
    }) as unknown as typeof fetch;
    const usgsCalls = () => urls.filter((u) => u.includes("earthquake.usgs.gov")).length;
    try {
      const auth = `Bearer ${tokenFor("u-nearby")}`;
      const pending = Array.from({ length: 6 }, () =>
        request(app).get("/v1/nearby/alerts?lat=51.5&lng=-0.12").set("Authorization", auth).then((r) => r));
      // Let every request reach the route before upstream answers
      for (let i = 0; i < 50 && usgsCalls() === 0; i++) await new Promise((r) => setTimeout(r, 20));
      await new Promise((r) => setTimeout(r, 200));
      release();
      const results = await Promise.all(pending);
      expect(results.map((r) => r.status)).toEqual([200, 200, 200, 200, 200, 200]);
      expect(usgsCalls()).toBe(1);
      expect(urls.filter((u) => u.includes("police.uk"))).toHaveLength(1);
      // Another instance (empty memory) is served from the shared Firestore cache
      clearNearbyMemoryCache();
      const other = await request(app).get("/v1/nearby/alerts?lat=51.5&lng=-0.12").set("Authorization", auth);
      expect(other.status).toBe(200);
      expect(usgsCalls()).toBe(1);
    } finally {
      globalThis.fetch = savedFetch;
      if (savedKey !== undefined) process.env.TOMTOM_API_KEY = savedKey;
      clearNearbyMemoryCache();
      clearGdacsCache();
    }
  });

  it("GDACS: concurrent misses download the list once", async () => {
    const { nearbyAlerts, clearGdacsCache } = jest.requireActual("../services/nearbyAlerts");
    clearGdacsCache();
    const calls: string[] = [];
    const fetchFn = async (url: string) => {
      calls.push(url);
      await new Promise((r) => setTimeout(r, 20));
      return { ok: true, status: 200, json: async () => ({ features: [] }) };
    };
    await Promise.all(Array.from({ length: 5 }, () => nearbyAlerts(30.66, 104.06, 30, { fetchFn })));
    expect(calls.filter((u) => u.includes("gdacs"))).toHaveLength(1);
    clearGdacsCache();
  });
});

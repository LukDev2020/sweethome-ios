import {
  haversine, gcj02ToWgs84, wgs84ToGcj02, outOfChina, speedBand, serverAverageSpeed,
  pathLength, offsetMeters, distance, bearing,
} from "../src/geo";

// People's Square, Shanghai (WGS-84)
const PEOPLES_SQUARE = { latitude: 31.2316, longitude: 121.4737 };

describe("haversine", () => {
  it("matches the backend formula on known distances", () => {
    // One degree of latitude on a 6371 km sphere
    expect(haversine(0, 0, 1, 0)).toBeCloseTo(111194.93, 1);
    // Toronto Union Station → Montreal Notre-Dame Basilica ≈ 504 km
    const d = haversine(43.6453, -79.3806, 45.5045, -73.5562);
    expect(d).toBeGreaterThan(500_000);
    expect(d).toBeLessThan(510_000);
    expect(haversine(31.2, 121.4, 31.2, 121.4)).toBe(0);
  });

  it("pathLength sums legs; offsetMeters moves by the metres asked", () => {
    const a = PEOPLES_SQUARE;
    const b = offsetMeters(a, 300, 400);
    expect(distance(a, b)).toBeCloseTo(500, 0);
    expect(pathLength([a, b, a])).toBeCloseTo(1000, 0);
    expect(bearing(a, offsetMeters(a, 100, 0))).toBeCloseTo(0, 0);
    expect(bearing(a, offsetMeters(a, 0, 100))).toBeCloseTo(90, 0);
  });
});

describe("GCJ-02", () => {
  it("People's Square: WGS-84 → GCJ-02 → WGS-84 round trip is under 1 m", () => {
    const gcj = wgs84ToGcj02(PEOPLES_SQUARE);
    const back = gcj02ToWgs84(gcj);
    expect(distance(PEOPLES_SQUARE, back)).toBeLessThan(1);
    expect(distance(PEOPLES_SQUARE, back)).toBeLessThan(0.01); // in fact sub-centimetre
  });

  it("the GCJ-02 shift in Shanghai is a few hundred metres (why AMap data can't be used raw)", () => {
    const shift = distance(PEOPLES_SQUARE, wgs84ToGcj02(PEOPLES_SQUARE));
    expect(shift).toBeGreaterThan(300);
    expect(shift).toBeLessThan(700);
    const gcj = wgs84ToGcj02(PEOPLES_SQUARE);
    // Shanghai shifts north-east-ish: longitude up, latitude down slightly
    expect(gcj.longitude).toBeGreaterThan(PEOPLES_SQUARE.longitude);
  });

  it("round trip < 1 m everywhere in the traces' Chinese cities", () => {
    for (const p of [
      { latitude: 31.2236, longitude: 121.4456 }, // Jing'an Temple
      { latitude: 31.2397, longitude: 121.4998 }, // Lujiazui
      { latitude: 39.9087, longitude: 116.3975 }, // Tiananmen
      { latitude: 22.5431, longitude: 114.0579 }, // Shenzhen
    ]) {
      expect(distance(p, gcj02ToWgs84(wgs84ToGcj02(p)))).toBeLessThan(1);
    }
  });

  it("is the identity outside China (Toronto, Paris, Tokyo)", () => {
    for (const p of [
      { latitude: 43.6453, longitude: -79.3806 },
      { latitude: 48.8565, longitude: 2.3524 },
      { latitude: 35.658, longitude: 139.7016 },
    ]) {
      expect(outOfChina(p.latitude, p.longitude)).toBe(p.longitude < 72.004 || p.longitude > 137.8347);
    }
    expect(wgs84ToGcj02({ latitude: 43.6453, longitude: -79.3806 })).toEqual({ latitude: 43.6453, longitude: -79.3806 });
    expect(gcj02ToWgs84({ latitude: 48.8565, longitude: 2.3524 })).toEqual({ latitude: 48.8565, longitude: 2.3524 });
  });
});

describe("speed bands (routes/trip.ts POST /:tripId/end)", () => {
  it("uses the backend thresholds: >80 km/h driving, >15 cycling, >1 walking", () => {
    expect(speedBand(0)).toBe("stationary");
    expect(speedBand(0.99 / 3.6)).toBe("stationary");
    expect(speedBand(1.3)).toBe("walking");
    expect(speedBand(14.99 / 3.6)).toBe("walking");
    expect(speedBand(15.01 / 3.6)).toBe("cycling");
    expect(speedBand(5)).toBe("cycling"); // 18 km/h
    expect(speedBand(16)).toBe("cycling"); // 57.6 km/h city driving: the backend says cycling
    expect(speedBand(80 / 3.6 + 0.01)).toBe("driving");
  });

  it("averages only valid reported speeds, like the server", () => {
    expect(serverAverageSpeed([1, null, 3, -1, undefined])).toBe(2);
    expect(serverAverageSpeed([])).toBe(0);
  });
});

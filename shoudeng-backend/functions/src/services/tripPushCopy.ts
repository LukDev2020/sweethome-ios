/**
 * Shared-trip push bodies without the place, for a guardian the person hides their
 * location from (the same rule as the arrival push, routes/arrival.ts). Kept apart
 * from services/pushCopy.ts; titles still come from there.
 */
import { Lang } from "./locale";

export interface NoPlaceTripCopy {
  started: (name: string, eta?: string) => string;
  arrived: (name: string) => string;
  late: (name: string, eta: string) => string;
}

const COPY: Record<Lang, NoPlaceTripCopy> = {
  zh: {
    started: (n, e) => e ? `${n}出发了，预计 ${e} 到` : `${n}出发了`,
    arrived: (n) => `${n}已到达目的地`,
    late: (n, e) => `${n}预计 ${e} 到，现在还没到`,
  },
  "zh-Hant": {
    started: (n, e) => e ? `${n}出發了，預計 ${e} 到` : `${n}出發了`,
    arrived: (n) => `${n}已到達目的地`,
    late: (n, e) => `${n}預計 ${e} 到，現在還沒到`,
  },
  en: {
    started: (n, e) => e ? `${n} is on the way, expected at ${e}` : `${n} is on the way`,
    arrived: (n) => `${n} arrived at their destination`,
    late: (n, e) => `${n} was expected at ${e} and hasn't arrived yet`,
  },
  fr: {
    started: (n, e) => e ? `${n} est en route, arrivée prévue à ${e}` : `${n} est en route`,
    arrived: (n) => `${n} est arrivé·e à destination`,
    late: (n, e) => `${n} était attendu·e à ${e} et n'est pas encore arrivé·e`,
  },
  ja: {
    started: (n, e) => e ? `${n}さんが出発しました。${e}ごろ到着予定です` : `${n}さんが出発しました`,
    arrived: (n) => `${n}さんが目的地に到着しました`,
    late: (n, e) => `${n}さんは${e}に到着予定でしたが、まだ到着していません`,
  },
};

export function noPlaceTripCopy(lang: Lang): NoPlaceTripCopy {
  return COPY[lang] ?? COPY.en;
}

import { defineAdapter, plain, ts } from '../../../../server/src/core/adapter.ts';
import { inBounds, type CityEvent } from '../../../../shared/model.ts';

const URL =
  "https://data.edmonton.ca/resource/k4tx-5k8p.json?$where=status%20in%20('Current','Emergency','Revised')&$limit=300";
const PORTAL = 'https://data.edmonton.ca/d/k4tx-5k8p';

interface Row {
  disruption_id?: string;
  date_issued?: string;
  start_date?: string;
  finish_date?: string;
  status?: string;
  on_street?: string;
  from_street?: string;
  to_street?: string;
  impact?: string;
  details?: string;
  description?: string;
  activity_type?: string;
  traffic_district?: string;
  infrastructure?: string;
  point?: { type?: string; coordinates?: [number, number] };
}

function titleCase(s: string | undefined): string {
  if (!s) return '';
  const trimmed = s.trim();
  if (!trimmed) return '';
  return trimmed === trimmed.toUpperCase()
    ? trimmed.charAt(0) + trimmed.slice(1).toLowerCase()
    : trimmed;
}

export default defineAdapter({
  id: 'edmonton-traffic-disruptions',
  intervalMs: 15 * 60e3,
  staleAfterMs: 2 * 60 * 60e3,
  async poll(ctx) {
    const rows = await ctx.json<Row[]>(URL);
    const now = Date.now();
    const out: CityEvent[] = [];

    for (const r of rows) {
      const id = r.disruption_id?.trim();
      const coords = r.point?.coordinates;
      if (!id || !coords || coords.length < 2) continue;
      const [lon, lat] = coords;
      if (!Number.isFinite(lat) || !Number.isFinite(lon) || !inBounds(lat, lon)) continue;

      const street = r.on_street?.trim() || 'Edmonton roadway';
      const segment =
        r.from_street && r.to_street
          ? `${r.from_street.trim()} to ${r.to_street.trim()}`
          : r.from_street?.trim() || undefined;
      const what = titleCase(r.impact) || titleCase(r.description) || titleCase(r.activity_type) || 'Traffic disruption';
      const isClosure = /closure/i.test(r.impact ?? '');
      const severity: 0 | 1 | 2 | 3 =
        r.status === 'Emergency' || /total closure/i.test(r.impact ?? '')
          ? 2
          : /directional closure/i.test(r.impact ?? '')
            ? 1
            : 0;

      const start = r.start_date ? ts(r.start_date) : undefined;
      const end = r.finish_date ? ts(r.finish_date) : undefined;
      const t = (r.date_issued ? ts(r.date_issued) : start) ?? now;

      out.push({
        id: `edmonton-traffic-disruptions:${id}`,
        kind: isClosure ? 'road-closure' : 'construction',
        source: 'edmonton-traffic-disruptions',
        basis: 'observed',
        title: `${what}, ${street}`,
        detail: r.details ? plain(r.details, 180) : undefined,
        lat,
        lon,
        place: segment ?? r.traffic_district?.trim() ?? undefined,
        t,
        start,
        end,
        severity,
        url: PORTAL,
        expires: now + 60 * 60e3,
        props: {
          status: r.status || undefined,
          impact: r.impact || undefined,
          activity: r.activity_type || undefined,
          infrastructure: r.infrastructure || undefined,
        },
      });
    }

    ctx.setEvents(out.slice(0, 300));
  },
});

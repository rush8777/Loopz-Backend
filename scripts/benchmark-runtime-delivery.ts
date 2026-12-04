import { createTestApp, signup } from "../tests/helpers.js";
import { experiences, experienceVersions, experienceImpressions } from "../src/db/schema.js";

const { app, db, cleanup } = await createTestApp();
try {
  const owner = await signup(app);
  const headers = { authorization: `Bearer ${owner.accessToken}` };
  const sites = `/orgs/${owner.org.id}/sites`;
  const site = (await app.inject({ method: "POST", url: sites, headers, payload: { name: "Delivery bench", domain: "bench.example.com" } })).json();
  const created = await app.inject({ method: "POST", url: `${sites}/${site.id}/experiences`, headers,
    payload: { kind: "widget", widgetType: "modal", name: "Benchmark", buildUrl: "https://bench.example.com", template: "blank", useBuildPageAsTarget: false } });
  const template = created.json().draftVersion.definition;
  template.targeting.frequency = { mode: "once_per_session" };
  let count = 0;
  for (const total of [0, 1, 10, 50, 100]) {
    for (; count < total; count++) {
      const id = `benchmark_${count}`, versionId = `version_${id}`;
      await db.insert(experiences).values({ id, siteId: site.id, kind: "widget", widgetType: "modal", name: id, status: "published", createdBy: owner.user.id, publishedVersionId: versionId });
      await db.insert(experienceVersions).values({ id: versionId, experienceId: id, versionNumber: 1, state: "published", createdBy: owner.user.id, definition: template });
      await db.insert(experienceImpressions).values({ experienceId: id, siteId: site.id, versionId,
        anonymousId: "visitor", sessionId: "old", shownAt: new Date() });
      for (let chunk = 0; chunk < 5; chunk++) await db.insert(experienceImpressions).values(Array.from({ length: 100 }, (_, index) => ({
        experienceId: id, siteId: site.id, versionId, anonymousId: `unrelated_${chunk * 100 + index}`, sessionId: "old", shownAt: new Date(),
      })));
    }
    const sqlClient = db.$client;
    const execute = sqlClient.execute;
    let statements = 0, impressions = 0, versions = 0;
    let plan: string[] | undefined;
    const queryBuckets = new Map<string, { count: number; rows: number; ms: number }>();
    sqlClient.execute = async function (...args: Parameters<typeof execute>) {
      const start = performance.now();
      const result = await execute.apply(this, args);
      const ms = performance.now() - start;
      statements++;
      const sql = typeof args[0] === "string" ? args[0] : args[0].sql;
      if (sql.includes('"experience_impressions"')) impressions += result.rows.length;
      if (sql.includes('"experience_versions"')) versions += result.rows.length;
      const source = sql.match(/from "([^"]+)"/)?.[1] ?? "other";
      const bucket = queryBuckets.get(source) ?? { count: 0, rows: 0, ms: 0 };
      bucket.count++;
      bucket.rows += result.rows.length;
      bucket.ms += ms;
      queryBuckets.set(source, bucket);
      if (source === "experience_impressions" && !plan) {
        const original = typeof args[0] === "string" ? { sql: args[0], args: args[1] } : args[0];
        const explained = await execute.call(this, { sql: "EXPLAIN QUERY PLAN " + sql, args: original.args });
        plan = explained.rows.map(row => String(row.detail));
      }
      return result;
    };
    const url = `/public/sites/${site.siteId}/experiences?url=https%3A%2F%2Fbench.example.com&anonymousId=visitor&sessionId=session`;
    const elapsed: number[] = [];
    let cpuStart = process.cpuUsage();
    let heapStart = process.memoryUsage().heapUsed;
    let payload = "";
    for (let i = 0; i < 35; i++) {
      statements = impressions = versions = 0;
      if (i === 5) {
        cpuStart = process.cpuUsage();
        heapStart = process.memoryUsage().heapUsed;
        queryBuckets.clear();
      }
      const start = performance.now();
      const result = await app.inject({ url, remoteAddress: `10.0.${total}.${i + 1}` });
      if (result.statusCode !== 200 || result.json().experiences.length !== total) throw Error(result.body.slice(0, 200));
      if (i >= 5) elapsed.push(performance.now() - start);
      payload = result.body;
    }
    sqlClient.execute = execute;
    elapsed.sort((a,b) => a-b);
    const cpu = process.cpuUsage(cpuStart);
    const queryTotals = Object.fromEntries(queryBuckets);
    console.log(JSON.stringify({ total, samples: elapsed.length, statements, impressions, versions, bytes: Buffer.byteLength(payload),
      p50: elapsed[14], p95: elapsed[28], meanCpuMs: (cpu.user + cpu.system) / elapsed.length / 1000,
      heapDelta: process.memoryUsage().heapUsed - heapStart, queryTotals, plan }));
  }
} finally {
  await app.close(); cleanup();
}

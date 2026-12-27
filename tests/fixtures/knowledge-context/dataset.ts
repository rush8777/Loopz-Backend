// Independent synthetic product terminology and labels. No production or visitor data.
const definitions = {
  erp: [
    ["Supplier directory","vendor register","find an approved vendor","Procurement","Vendor status"],
    ["Purchase order","buying request","raise a purchase order","Procurement","Manager approval"],
    ["Goods receipt","delivery intake","record items received","Warehouse","Receiving reference"],
    ["Stock transfer","warehouse move","relocate inventory","Inventory","Destination depot"],
    ["Cycle count","shelf audit","reconcile stock quantities","Inventory","Count variance"],
    ["Return authorization","supplier return","send defective goods back","Procurement","Return reason"],
    ["Landed cost","freight allocation","allocate shipping charges","Finance","Cost allocation"],
    ["Reorder point","restock threshold","set minimum inventory","Inventory","Safety stock"],
    ["Lot tracking","batch trace","locate a product batch","Warehouse","Lot identifier"],
    ["Invoice match","three way match","compare invoice and receipt","Finance","Purchase reference"],
  ],
  crm: [
    ["Lead assignment","prospect routing","route incoming leads","Sales","Owner territory"],
    ["Deal pipeline","opportunity stages","move a sales opportunity","Sales","Stage criteria"],
    ["Contact merge","duplicate cleanup","combine duplicate contacts","Contacts","Primary contact"],
    ["Sequence enrollment","outreach cadence","enroll a prospect","Engagement","Opt out status"],
    ["Lead scoring","qualification rating","score interested prospects","Sales","Scoring rules"],
    ["Revenue forecast","sales projection","forecast closing revenue","Reports","Forecast period"],
    ["Meeting booking","appointment scheduling","schedule a demo","Calendar","Availability window"],
    ["Account hierarchy","company relationships","associate subsidiaries","Accounts","Parent company"],
    ["Email template","message snippet","reuse sales email copy","Engagement","Template owner"],
    ["Activity timeline","interaction history","review prospect interactions","Contacts","Activity date"],
  ],
  projects: [
    ["Sprint board","iteration board","organize sprint work","Planning","Sprint capacity"],
    ["Task dependency","blocking relation","link dependent tasks","Tasks","Predecessor task"],
    ["Milestone","delivery checkpoint","track delivery dates","Roadmap","Target date"],
    ["Workload view","resource allocation","balance team assignments","Planning","Available hours"],
    ["Time entry","timesheet record","log billable work","Timesheets","Work duration"],
    ["Project template","blueprint","reuse project structure","Projects","Template version"],
    ["Task recurrence","repeat schedule","repeat weekly tasks","Tasks","Recurrence interval"],
    ["Risk register","issue log","document delivery risks","Roadmap","Impact severity"],
    ["Custom field","metadata property","add task attributes","Settings","Field type"],
    ["Portfolio report","project rollup","compare project progress","Reports","Reporting period"],
  ],
  support: [
    ["Ticket triage","case sorting","prioritize incoming requests","Inbox","Priority level"],
    ["SLA timer","response deadline","track response commitments","Policies","Service tier"],
    ["Escalation rule","case escalation","route urgent cases","Policies","Escalation owner"],
    ["Saved reply","canned response","reuse support replies","Inbox","Reply language"],
    ["Ticket assignment","case ownership","assign a support case","Inbox","Agent availability"],
    ["Customer portal","help center","enable self service access","Channels","Portal visibility"],
    ["Satisfaction survey","CSAT questionnaire","collect support feedback","Reports","Survey trigger"],
    ["Ticket merge","case consolidation","combine related cases","Inbox","Primary ticket"],
    ["Business hours","support schedule","define agent coverage","Policies","Time zone"],
    ["Incident status","service bulletin","report service interruptions","Channels","Incident severity"],
  ],
  automation: [
    ["Webhook trigger","event listener","start from an incoming event","Triggers","Event signature"],
    ["Schedule trigger","cron timer","run at a specified interval","Triggers","Schedule zone"],
    ["Condition branch","decision path","split workflow by condition","Logic","Boolean expression"],
    ["Data mapping","field transform","map output into an input","Logic","Source field"],
    ["Retry policy","backoff rule","recover failed workflow steps","Settings","Retry limit"],
    ["Run history","execution log","inspect past workflow runs","Monitoring","Run identifier"],
    ["Connector credential","integration secret","connect an external service","Connections","Credential scope"],
    ["Approval step","human gate","wait for human review","Actions","Approver role"],
    ["Batch iterator","loop action","process a collection","Logic","Batch size"],
    ["Error handler","failure path","handle a failed operation","Monitoring","Error category"],
  ],
} as const;
export type Domain = keyof typeof definitions;
export const domains = Object.keys(definitions) as Domain[];
export type Article = { id: string; html: string; expected: string[] };
export type Question = { id: string; domain: Domain; kind: string; question: string; relevant: string[] };
export function project(domain: Domain) {
  const articles: Article[] = [], questions: Question[] = [];
  const add = (id: string, title: string, html: string, expected: string[]) =>
    articles.push({ id, html: `<html><head><title>${title}</title></head><body><nav>Unrelated navigation</nav><article><h1>${title}</h1>${html}</article><footer>Private footer</footer></body></html>`, expected });
  definitions[domain].forEach(([title, alias, objective, module, prerequisite], i) => {
    const id = `${domain}-${i}`, policy = id + "-policy", code = `${domain.toUpperCase()}-${100 + i}`;
    add(id, title, `<h2>${module}</h2><h3>Procedure</h3><p>To ${objective}, use ${title}, sometimes called ${alias}. Reference ${code}.</p><ol start="1"><li><p>Open ${module} and choose ${title}.</p></li><li>Check ${prerequisite} before continuing.</li><li>Review the summary and confirm only if authorized.</li><li>Check the resulting status.</li><li>Record the reference.</li><li>Return to the list.</li><li>Check the audit history.</li></ol><h3>Outcome</h3><table><tr><th>Condition</th><th>Result</th></tr><tr><td>Ready</td><td>Review permitted</td></tr><tr><td>Blocked</td><td>Request help</td></tr></table>`, ["1. Open", "7. Check", "Condition", "Result", prerequisite]);
    add(policy, title + " requirements", `<h2>Policy</h2><p>${title} requires ${prerequisite}. If validation fails, stop. Never treat an old reference as authorization.</p><p>Review the current rule in ${module}.</p>`, [prerequisite, "If validation fails, stop"]);
    const cases: [string,string,string[]][] = [
      ["exact", title, [id]], ["exact", `How do I use ${title}?`, [id]], ["entity", code, [id]],
      ["paraphrase", `Help me ${objective}`, [id]], ["alias", `Where is the ${alias}?`, [id]],
      ["prerequisite", `What are the ${title} requirements?`, [policy]], ["multi-document", `Explain ${title} procedure and requirements`, [id,policy]],
      ["condition", `What happens if ${title} validation fails?`, [policy]], ["ambiguous", `${module} settings`, []],
      ["unanswerable", `Quantum telescope calibration ${code.slice(0,2)}X`, []],
    ];
    cases.forEach(([kind, question, relevant], j) => questions.push({ id: id+"-q"+j, domain, kind, question, relevant }));
  });
  return { articles, questions };
}
export const questions = domains.flatMap(domain => project(domain).questions);

/** Standalone fixture UI for optional Chromium/manual integration; no production bundle import. */
export function interfaceFixture(domain: Domain) {
  const controls = definitions[domain].map(([title, , , module, prerequisite], i) =>
    `<section aria-label="${module}"><h2>${title}</h2><label>${prerequisite}<input id="field-${i}" /></label><button type="button" data-testid="${domain}-${i}">Open ${title}</button><output aria-live="polite"></output></section>`).join("");
  return `<!doctype html><html><body><main><h1>${domain} workspace</h1>${controls}</main></body></html>`;
}

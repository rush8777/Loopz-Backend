import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import {createTestApp,signup} from './helpers.js';
import {definitionSchemaFor} from '../src/lib/experiences/validation.js';
import {publishReviewed} from './reviewedPublish.js';
import { VISUAL_PRESETS } from "../src/lib/themes/presets.js";

const catalog=[
 ['widget-welcome-modal','widget','modal'],['widget-feature-announcement','widget','modal'],['widget-upgrade-slideout','widget','slideout'],['widget-feature-tooltip','widget','anchored_card'],['widget-notification-toast','widget','toast'],
 ['guide-new-user-onboarding','guide',null],['guide-feature-discovery','guide',null],['guide-product-tour','guide',null],
 ['survey-csat','widget','survey'],['survey-nps','widget','survey'],['survey-feature-feedback','widget','survey'],
 ['checklist-getting-started','checklist',null],['checklist-account-setup','checklist',null],['checklist-product-activation','checklist',null],
] as const;

describe('bundled experience templates and reusable styles',()=>{
 let ctx:Awaited<ReturnType<typeof createTestApp>>;beforeEach(async()=>ctx=await createTestApp());afterEach(async()=>{await ctx.app.close();ctx.cleanup();});
 async function setup(suffix='templates'){const owner=await signup(ctx.app,{email:`${suffix}@example.com`}),headers={authorization:`Bearer ${owner.accessToken}`};const site=(await ctx.app.inject({method:'POST',url:`/orgs/${owner.org.id}/sites`,headers,payload:{name:'Template site',domain:`${suffix}.example.com`}})).json();return{owner,headers,site,base:`/orgs/${owner.org.id}/sites/${site.id}`};}
 it('lists every requested category and instantiates validated visual documents and structured surveys with fresh nested IDs',async()=>{
  const f=await setup();let listed=0;for(const [kind,widgetType] of [['guide',null],['widget','modal'],['widget','slideout'],['widget','anchored_card'],['widget','toast'],['widget','survey'],['checklist',null]] as const){const response=await ctx.app.inject({method:'GET',url:`${f.base}/experience-templates?kind=${kind}${widgetType?`&widgetType=${widgetType}`:''}`,headers:f.headers});expect(response.statusCode,response.body).toBe(200);listed+=response.json().templates.length;}expect(listed).toBe(14);
  const seen=new Set<string>();for(const [template,kind,widgetType] of catalog){const create=await ctx.app.inject({method:'POST',url:`${f.base}/experiences`,headers:f.headers,payload:{kind,widgetType,builderMode:'onsite',name:`${template}-${Math.random()}`,buildUrl:'https://templates.example.com/app',template,theme:{source:'template'},useBuildPageAsTarget:false}});expect(create.statusCode,`${template}: ${create.body}`).toBe(201);const definition=create.json().draftVersion.definition;expect(definitionSchemaFor(kind,widgetType).safeParse(definition).success).toBe(true);if(widgetType === 'survey') {
    expect(definition.survey.presentation).toBe('structured');
    expect(definition.builder).toBeUndefined();
    for (const step of definition.survey.steps) {
      expect(step.builder).toBeUndefined();
      const ids = [step.id, ...step.questions.flatMap((question: { id: string; options?: Array<{ id: string }> }) =>
        [question.id, ...(question.options ?? []).map(option => option.id)])];
      expect(ids.some(id => seen.has(id))).toBe(false);
      ids.forEach(id => seen.add(id));
    }
    continue;
  }
  const docs=kind==='guide'?definition.steps.map((step:any)=>step.builder.projectData.movcues.onsiteDocument):[definition.builder.projectData.movcues.onsiteDocument];
  expect(docs.every((doc:any)=>doc.schemaVersion===(kind==='checklist'?4:2))).toBe(true);
  const ids=(JSON.stringify(docs).match(/(?:document|cell|block|action|question|option|step|item)_[A-Za-z0-9_-]+/g)??[]);
  expect(ids.some(id=>seen.has(id))).toBe(false);ids.forEach(id=>seen.add(id));
  if(kind==='checklist')expect(definition.items.every((item:any)=>JSON.stringify(docs).includes(item.id))).toBe(true);}
 });
 it('applies theme sources, preserves cell overrides and publishes real template drafts for all four runtimes',async()=>{
  const f=await setup('template-publish'),templates=[['widget-welcome-modal','widget','modal'],['guide-new-user-onboarding','guide',null],['survey-csat','widget','survey'],['checklist-getting-started','checklist',null]] as const;
  const { background, primary } = VISUAL_PRESETS.dark.colors;
  for(const [template,kind,widgetType] of templates){const created=(await ctx.app.inject({method:'POST',url:`${f.base}/experiences`,headers:f.headers,payload:{kind,widgetType,builderMode:'onsite',name:`Publish ${template}`,buildUrl:'https://template-publish.example.com/app',template,theme:{source:'preset',preset:'dark'},useBuildPageAsTarget:false}})).json();expect(created.draftVersion.definition.visualTheme).toMatchObject({source:'preset',preset:'dark',templateId:template});expect(created.draftVersion.definition.design.theme).toMatchObject({background,primary});const published=await publishReviewed(ctx.app,{method:'POST',url:`${f.base}/experiences/${created.id}/publish`,headers:f.headers});expect(published.statusCode,published.body).toBe(200);expect(published.json().publishedVersion.definition.template.id).toBe(template);}
 });
 it("uses the preset's component styling and editable starter composition in runtime previews", async () => {
  const { base, headers } = await setup("premium-previews");
  for (const [id, preset] of Object.entries(VISUAL_PRESETS)) {
   const result = await ctx.app.inject({ method: "POST", url: `${base}/theme-previews`, headers, payload: preset });
   expect(result.statusCode, result.body).toBe(200);
   const { previews } = result.json();
   expect(previews).toHaveLength(11);
   const modal = previews.find((preview: { id: string }) => preview.id === "modal").definition;
   const tooltip = previews.find((preview: { id: string }) => preview.id === "anchored_card").definition;
   const slideout = previews.find((preview: { id: string }) => preview.id === "slideout").definition;
   expect(modal.design.theme.siteTheme.surfaceFinish).toBe(id === "modern" ? "glass" : undefined);
   expect(modal.builder.html.includes("data:image/jpeg;base64,")).toBe(id === "modern");
   expect(modal.content.secondaryAction).toEqual({ label: "Maybe later", type: "dismiss" });
   expect(slideout.builder.html).toContain("Maybe later");
   expect(tooltip.design.theme.siteTheme.typography.headingFontSize).toBe(preset.components?.anchored_card?.headingFontSize);
   expect(tooltip.design.theme.siteTheme.typography.headingFontSize).toBeLessThan(modal.design.theme.siteTheme.typography.headingFontSize);
  }
 });
 it("publishes the Glacier welcome modal with its artwork and theme snapshot", async () => {
  const { base, headers } = await setup("glacier-welcome");
  const created = await ctx.app.inject({
   method: "POST", url: `${base}/experiences`, headers,
   payload: {
    kind: "widget", widgetType: "modal", builderMode: "onsite", name: "Glacier welcome",
    buildUrl: "https://glacier-welcome.example.com/", template: "widget-welcome-modal",
    theme: { source: "preset", preset: "modern" },
   },
  });
  expect(created.statusCode, created.body).toBe(201);
  const published = await publishReviewed(ctx.app, {
   method: "POST", url: `${base}/experiences/${created.json().id}/publish`, headers,
  });
  expect(published.statusCode, published.body).toBe(200);
  const { definition } = published.json().publishedVersion;
  expect(definition.design.theme.siteTheme.surfaceFinish).toBe("glass");
  expect(definition.builder.html).toContain("data:image/jpeg;base64,");
  expect(definition.content.secondaryAction).toEqual({ label: "Maybe later", type: "dismiss" });
 });
 it('saves, renames, applies and deletes site-scoped styles while rejecting cross-site access',async()=>{
  const f=await setup('style-owner'),other=await signup(ctx.app,{email:'style-other@example.com'}),tokens={version:1,colors:{background:'#fff',surface:'#f8fafc',text:'#111827',mutedText:'#64748b',primary:'#7c3aed',primaryForeground:'#fff',border:'#e2e8f0'},typography:{bodyFontFamily:'Inter, sans-serif',headingFontFamily:'Inter, sans-serif',bodyFontSize:16,headingFontSize:28,bodyFontWeight:400,headingFontWeight:700,bodyLineHeight:1.5,headingLineHeight:1.2},radii:{sm:4,md:10,lg:20},shadows:{sm:{x:0,y:2,blur:8,spread:0,color:'rgba(0,0,0,.1)'},md:{x:0,y:12,blur:32,spread:0,color:'rgba(0,0,0,.18)'}}};
  const created=await ctx.app.inject({method:'POST',url:`${f.base}/style-presets`,headers:f.headers,payload:{name:'Product polish',tokens}});expect(created.statusCode,created.body).toBe(201);const id=created.json().preset.id;expect((await ctx.app.inject({method:'GET',url:`${f.base}/style-presets`,headers:f.headers})).json().presets).toHaveLength(1);expect((await ctx.app.inject({method:'GET',url:`${f.base}/style-presets`,headers:{authorization:`Bearer ${other.accessToken}`}})).statusCode).toBe(404);expect((await ctx.app.inject({method:'PATCH',url:`${f.base}/style-presets/${id}`,headers:f.headers,payload:{name:'Renamed polish'}})).json().preset.name).toBe('Renamed polish');expect((await ctx.app.inject({method:'DELETE',url:`${f.base}/style-presets/${id}`,headers:f.headers})).statusCode).toBe(204);
 });
 it("stores reusable structures with fresh IDs and discards original content and behavior", async () => {
  const f = await setup("saved-layout");
  const outsider = await setup("other-layout");
  const create = (name: string, kind: "guide" | "checklist" | "widget", widgetType: "modal" | "survey" | null, template: string) => ctx.app.inject({
   method: "POST", url: `${f.base}/experiences`, headers: f.headers,
   payload: { kind, widgetType, builderMode: "onsite", name, buildUrl: "https://saved-layout.example.com/private", template, useBuildPageAsTarget: true },
  });
  const examples = [
   ["guide", null, "guide-product-tour", "Keep work organized"],
   ["checklist", null, "checklist-getting-started", "Personalize your workspace"],
   ["widget", "modal", "widget-welcome-modal", "Discover the essentials"],
   ["widget", "survey", "survey-csat", "How was your experience?"],
  ] as const;
  for (const [kind, widgetType, builtIn, originalCopy] of examples) {
   const created = await create(`Original ${builtIn}`, kind, widgetType, builtIn);
   expect(created.statusCode, created.body).toBe(201);
   const { id, draftVersion } = created.json();
   const source = `${f.base}/experiences/${id}/save-template`;
   const payload = { name: `Saved ${builtIn}`, versionId: draftVersion.id, revision: draftVersion.revision };
   expect((await ctx.app.inject({ method: "POST", url: source, headers: f.headers, payload: { ...payload, revision: payload.revision + 1 } })).statusCode).toBe(409);
   const stored = await ctx.app.inject({ method: "POST", url: source, headers: f.headers, payload });
   expect(stored.statusCode, stored.body).toBe(201);
   const template = stored.json().template;
   const wrongSite = await ctx.app.inject({ method: "POST", url: `${outsider.base}/experiences`, headers: outsider.headers,
    payload: { kind, widgetType, builderMode: "onsite", name: "Cross-tenant attempt", template: template.id, buildUrl: "https://other-layout.example.com/" } });
   expect(wrongSite.statusCode).toBe(404);
   const cloned = await create(`New ${builtIn}`, kind, widgetType, template.id);
   expect(cloned.statusCode, cloned.body).toBe(201);
   const clone = cloned.json().draftVersion.definition;
   expect(clone.template).toEqual({ id: template.id, version: 1 });
   expect(definitionSchemaFor(kind, widgetType).safeParse(clone).success).toBe(true);
   expect(JSON.stringify(clone)).not.toContain(originalCopy);
   expect(JSON.stringify(clone)).not.toContain(draftVersion.id);
   expect((await ctx.app.inject({ method: "DELETE", url: `${f.base}/saved-experience-templates/${template.id}`, headers: f.headers })).statusCode).toBe(204);
   expect((await ctx.app.inject({ method: "GET", url: `${f.base}/experiences/${cloned.json().id}`, headers: f.headers })).json().draftVersion.definition).toEqual(clone);
  }
 });
});

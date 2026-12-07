import { describe, expect, it } from "vitest";
import { buildNavigationGraph, navigationSummary, planNavigation, shortestPaths } from "../src/lib/interfaceKnowledge/navigation.js";
import type { InterfaceDefinition, InterfaceElement } from "../src/lib/interfaceKnowledge/contracts.js";

const link = (label: string, destination?: string, reliable = false): InterfaceElement => ({
  id: label, label, destination, role: "link", category: "Navigation", readable: true,
  description: "", selectors: reliable ? ['[data-testid="navigation"]'] : [],
});
const page = (name: string, route: string, elements: InterfaceElement[] = []) => ({
  id: route, name, route, revision: "approved", definition: {
    schemaVersion: 1, description: "", mode: "curated", liveEnabled: false, audience: "all",
    staleDays: 30, skillIds: [], elements,
  } satisfies InterfaceDefinition,
});

describe("approved interface navigation", () => {
  const dashboard = page("Dashboard", "/", [link("Settings", "/settings", true), link("Projects", "/projects")]);
  const settings = page("Settings", "/settings", [link("Team", "/team"), link("Dashboard", "/")]);
  const team = page("Team", "/team", [link("Members", "/members"), link("Invite member")]);
  const members = page("Members", "/members", [link("Access permissions")]);
  const projects = page("Projects", "/projects", [{ ...link("Project settings", "/settings"), readable: false }]);

  it("finds shortest verified paths across cycles and only describes approved facts", () => {
    const graph = buildNavigationGraph([dashboard, settings, team, members, projects]);
    expect(shortestPaths(graph, "/").get("/members")).toHaveLength(3);
    expect(shortestPaths(graph, "/").get("/projects")).toHaveLength(1);
    const result = planNavigation(graph, "/", "How can I invite a team member?");
    expect(result?.message).toBe("From Dashboard, select “Settings” to open Settings. From Settings, select “Team” to open Team. On Team, look for “Invite member”.");
    expect(result && JSON.stringify(navigationSummary(result))).not.toMatch(/data-testid|\/settings/);
    expect(planNavigation(graph, "/", "Why can’t I access Team?")).toBeUndefined();
  });

  it("drops absent intermediates, ambiguous links, and parameterized destinations", () => {
    const constrained = { ...dashboard, definition: { ...dashboard.definition, elements: [
      link("First Team link", "/team"), link("Other Team link", "/team"), link("Project", "/projects/example"),
    ] } };
    const dynamic = page("Project details", "/projects/:id");
    const graph = buildNavigationGraph([constrained, team, dynamic]);
    expect(graph.edges.get("/")).toEqual([]);
    expect(planNavigation(graph, "/", "Where do I invite a member?")).toMatchObject({ kind: "unreachable" });
    expect(planNavigation(graph, "/", "Where are projects?")?.message).not.toContain("/projects/example");
  });

  it("prefers a reliable duplicate route and surfaces ambiguous destinations", () => {
    const source = page("Dashboard", "/", [link("Go to team", "/team"), link("Team navigation", "/team", true)]);
    const other = page("Admin Team", "/admin-team", [link("Invite member")]);
    const graph = buildNavigationGraph([source, team, other]);
    expect(shortestPaths(graph, "/").get("/team")?.[0].control.label).toBe("Team navigation");
    expect(planNavigation(graph, "/", "Where can I invite a member?")).toMatchObject({ kind: "clarify" });
  });

  it("understands ordinary navigation questions and verified link aliases", () => {
    const home = page("Home", "/home", [link("Continue to overview", "/")]);
    const graph = buildNavigationGraph([home, dashboard, settings, team]);
    expect(planNavigation(graph, home.id, "how to go to dashboard?")).toMatchObject({ kind: "planned", plan: { destination: { id: dashboard.id } } });
    expect(planNavigation(graph, home.id, "Take me to Continue to overview")?.kind).toBe("planned");
    expect(planNavigation(graph, dashboard.id, "How do I go to Team?")).toMatchObject({ kind: "planned", plan: { steps: [expect.anything(), expect.anything()] } });
    expect(planNavigation(graph, dashboard.id, "How do I get to Dashboard?")?.kind).toBe("current");
  });
});

import { describe, expect, it } from "vitest";
import { buildNavigationGraph, navigationSummary, shortestPaths } from "../src/lib/interfaceKnowledge/navigation.js";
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
    const result = navigationSummary({ kind: "planned", plan: { schemaVersion: 1,
      destination: team, steps: shortestPaths(graph, "/").get(team.id)! } });
    expect(result).toEqual({ kind: "planned", destination: "Team", steps: [
      { from: "Dashboard", to: "Settings", control: "Settings" }, { from: "Settings", to: "Team", control: "Team" },
    ] });
    expect(JSON.stringify(result)).not.toMatch(/data-testid|\/settings/);
  });

  it("drops absent intermediates, ambiguous links, and parameterized destinations", () => {
    const constrained = { ...dashboard, definition: { ...dashboard.definition, elements: [
      link("First Team link", "/team"), link("Other Team link", "/team"), link("Project", "/projects/example"),
    ] } };
    const dynamic = page("Project details", "/projects/:id");
    const graph = buildNavigationGraph([constrained, team, dynamic]);
    expect(graph.edges.get("/")).toEqual([]);
    expect(shortestPaths(graph, "/").size).toBe(1);
    expect(graph.routes.has("/projects/example")).toBe(false);
  });

  it("prefers a reliable duplicate route and surfaces ambiguous destinations", () => {
    const source = page("Dashboard", "/", [link("Go to team", "/team"), link("Team navigation", "/team", true)]);
    const other = page("Admin Team", "/admin-team", [link("Invite member")]);
    const graph = buildNavigationGraph([source, team, other]);
    expect(shortestPaths(graph, "/").get("/team")?.[0].control.label).toBe("Team navigation");
    expect(shortestPaths(graph, "/").has(other.id)).toBe(false);
  });

  it("verifies a selected unique link without guessing among shared destinations", () => {
    const source = page("Home", "/", [link("Team", "/team", true),
      { ...link("Members", "/team"), selectors: ['[data-testid="members"]'] }]);
    const graph = buildNavigationGraph([source, team]);
    expect(shortestPaths(graph, source.id).has(team.id)).toBe(false);
    expect(graph.explicitEdges.get(source.id)?.map(edge => edge.control.id)).toEqual(["Team", "Members"]);
    source.definition.elements[1].selectors = source.definition.elements[0].selectors;
    expect(buildNavigationGraph([source, team]).explicitEdges.get(source.id)).toEqual([]);
  });

  it("retains verified link aliases without routing on visitor wording", () => {
    const home = page("Home", "/home", [link("Continue to overview", "/")]);
    const graph = buildNavigationGraph([home, dashboard, settings, team]);
    expect(shortestPaths(graph, home.id).get(dashboard.id)?.[0].control.label).toBe("Continue to overview");
    expect(shortestPaths(graph, dashboard.id).get(team.id)).toHaveLength(2);
    expect(shortestPaths(graph, dashboard.id).get(dashboard.id)).toEqual([]);
  });
});

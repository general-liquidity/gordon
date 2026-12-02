/** Pure selection shared by runtime construction and offline operator tooling. */
export type GordonToolProfile = "all" | "hot" | "research";

export function getGordonToolProfile(env: NodeJS.ProcessEnv = process.env): GordonToolProfile {
  const tier = env.GORDON_TOOL_TIER;
  return tier === "hot" || tier === "research" ? tier : "all";
}

export function describeGordonToolProfile(env: NodeJS.ProcessEnv = process.env) {
  const profile = getGordonToolProfile(env);
  const tier = env.GORDON_TOOL_TIER;
  return {
    formatVersion: 1,
    profile,
    footprint: profile === "research" ? "narrow" : "wide",
    selection:
      tier === undefined ? "default" : tier === profile ? "environment" : "unrecognized_default",
    directModelTools:
      profile === "research"
        ? "research_and_evidence"
        : profile === "hot"
          ? "standard_without_cold_tier"
          : "standard_with_cold_tier",
    executionToolsInProfile: profile !== "research",
    subagentsInProfile: profile !== "research",
    mcpToolsInProfile: profile !== "research",
    offloadedEvidenceReaderInProfile: true,
    changesDirectOperatorPermissions: false,
    liveInventoryInspected: false,
  } as const;
}

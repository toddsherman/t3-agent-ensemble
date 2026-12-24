// Only known audit categories leave the measurement layer.
export const phases = Object.freeze(["planning", "work", "checker", "specialist", "verification", "repair"]);

export function phase(step) {
  const role = step?.role;
  if (role === "checker") return "checker";
  if (typeof role === "string" && role.startsWith("specialist-")) return "specialist";
  if (role === "planner" || role === "investigator") return "planning";
  if (typeof step?.stage === "string" && step.stage.startsWith("repair-")) return "repair";
  if (["review", "correctness", "adversarial", "test-designer"].includes(role)) return "verification";
  return "work";
}

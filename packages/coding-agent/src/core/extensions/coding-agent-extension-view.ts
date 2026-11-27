// Extension import view for @lykos/coding-agent (and legacy compat aliases):
// re-exports both the headless root and the interactive UI/theme exports so
// extensions importing UI components or theme helpers from the package root
// keep working while normal headless sessions never load @lykos/tui.
export * from "../../index.ts";
export * from "../../interactive.ts";

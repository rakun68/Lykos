/**
 * lykos-tui's arguments when the command line opens it: none, `--model`/`-m <model>`, and a first prompt. A prompt is
 * one quoted argument with a space in it, so a mistyped command is still an unknown command. Undefined when the line
 * names a command.
 */
export function tuiOpening(argv: readonly string[]): string[] | undefined {
  const out: string[] = [];
  let prompt: string | undefined;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    const inline = /^--model=(.+)$/.exec(arg)?.[1];
    if (inline !== undefined) out.push("--model", inline);
    else if ((arg === "--model" || arg === "-m") && argv[i + 1] !== undefined) out.push("--model", argv[(i += 1)]!);
    else if (prompt === undefined && !arg.startsWith("-") && /\s/.test(arg.trim())) prompt = arg;
    else return undefined;
  }
  return prompt === undefined ? out : [...out, "--prompt", prompt];
}

/**
 * lykos-tui's arguments when the command line opens it: none, `--model`/`-m <model>`, and a first prompt. A prompt is
 * one quoted argument with a space in it, so a mistyped command is still an unknown command. Undefined when the line
 * names a command; `error` when it opens lykos-tui with something it does not take.
 */
export function tuiOpening(argv: readonly string[]): { args: string[] } | { error: string } | undefined {
  const out: string[] = [];
  let prompt: string | undefined;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    const inline = /^--model=(.+)$/.exec(arg)?.[1];
    if (inline !== undefined) out.push("--model", inline);
    else if (arg === "--model" || arg === "-m") {
      const model = argv[(i += 1)];
      if (model === undefined) return { error: `${arg} needs a model (provider/model)` };
      out.push("--model", model);
    } else if (prompt === undefined && !/^--?[A-Za-z]/.test(arg) && /\s/.test(arg.trim())) prompt = arg;
    // Before anything of lykos-tui's own, it is a command.
    else if (out.length === 0 && prompt === undefined) return undefined;
    else return { error: prompt !== undefined ? `one first prompt at a time; also got ${JSON.stringify(arg)}` : `${JSON.stringify(arg)} is not understood after --model: a first prompt is one quoted argument of more than one word` };
  }
  return { args: prompt === undefined ? out : [...out, "--prompt", prompt] };
}

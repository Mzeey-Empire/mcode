const words = `a i
an at be by do go if in is it me my no of on or so to up us we
air arm art ask bag bed bee big bit box bus cap car cat cup cut day dog dry ear eat egg end eye far few fit fix fly fog fun gap gas gum hat hay hot ice ink jam
arch area atom baby back ball band bank bark base bath beam bear beat bell belt bend bird blue boat body bolt bone book bowl burn bush cake calm camp card care case cast cave cell chat chip clay club
river about above acorn adopt after again agent ahead agree album allow alone along apple apply arise awake basic beach began being below bench birch blade blank block board boost brain bread break brick brief bring broad brown brush build
circle smooth spring square stable stream street studio willow window winter within wonder wooden worker worthy yellow custom flower forest garden pillow pocket potato retire sample season second timber timely timing tissue
waiters weather ability account achieve acquire advance archive arrange arrival article attempt average balance barrier battery bearing bedroom benefit bicycle blanket blossom booking bracket builder cabinet capital capture careful carrier central century certain chamber channel chapter chicken closing cluster collect
charcoal
attention afternoon direction
background collection connection consistent continuous dictionary difference discussion experience expression generation horizontal
information instruction interaction observation opportunity performance possibility recognition replacement requirement surrounding temperature
conversation contribution illustration organisation presentation
understanding communication consideration configuration contributions opportunities
interpretation representation transportation
characteristics`.split(/\s+/);
const executables = "git rg bun node npm ls cat sed grep find pwsh python gh echo test".split(" ");
const extensions = new Set("ts tsx js json md css sql py sh".split(" "));
const flags = new Set(["-n", "-l", "--json"]);

/** Creates deterministic readable replacements for untrusted prose, paths and shell text. */
export function readableFiller(digest: (domain: string, value: string) => string, sourceWords: ReadonlySet<string>) {
  const fillerWords = words.filter((value) => !sourceWords.has(value));
  if (fillerWords.length === 0) throw new Error("No safe replay filler words");
  const choose = (values: readonly string[], domain: string, source: string) => values[Number.parseInt(digest(domain, source).slice(0, 8), 16) % values.length]!;
  function word(source: string): string {
    const lower = source.toLowerCase();
    const candidates = fillerWords.filter((value) => value !== lower);
    const distance = Math.min(...candidates.map((value) => Math.abs(value.length - source.length)));
    const replacement = choose(candidates.filter((value) => Math.abs(value.length - source.length) === distance), "word", lower);
    if (source === source.toUpperCase()) return replacement.toUpperCase();
    if (/^[A-Z]/.test(source)) return replacement[0]!.toUpperCase() + replacement.slice(1);
    return replacement;
  }
  function path(source: string): string {
    const extension = source.match(/\.([a-z]+)["']?$/i)?.[1]?.toLowerCase();
    return `src/${word("folder")}/${word(source.replace(/[^a-z]/gi, "").slice(0, 8) || "file")}.${extension && extensions.has(extension) ? extension : "ts"}`;
  }
  function executableName(argument: string): string {
    const basename = argument.split(/[\\/]/).at(-1)?.replace(/\.exe$/i, "") ?? "";
    return executables.includes(basename) ? basename : choose(executables, "executable", basename);
  }
  function shellArgument(argument: string): string {
    if (/^(?:"[^"\n]*"|'[^'\n]*')$/.test(argument)) {
      const quote = argument[0]!;
      return quote + shellArgument(argument.slice(1, -1)) + quote;
    }
    const flagValue = argument.match(/^(--?[a-z][\w-]*)=([\s\S]*)$/i);
    if (flagValue) return shellArgument(flagValue[1]!) + "=" + shellArgument(flagValue[2]!);
    if (/^--?[a-z][\w-]*$/i.test(argument)) {
      return flags.has(argument) ? argument : argument.replace(/[a-z]+/gi, word);
    }
    return /[\\/]|\.[a-z]+$/i.test(argument) ? path(argument) : text(argument);
  }
  function command(source: string): string {
    let executable = true;
    let redirectTarget = false;
    return source.replace(/\s+|(?:\d*(?:>>?|<<?|<>)|&>>?)(?:&(?:\d+|-))?|&&|\|\||[|;&]|(?:\\[^\n]|"[^"\n]*"|'[^'\n]*'|[^\s|;&<>"'\\])+|\\/g, (token) => {
      if (/^\s+$/.test(token)) {
        if (token.includes("\n")) {
          executable = true;
          redirectTarget = false;
        }
        return token;
      }
      if (/^(?:\d*(?:>>?|<<?|<>)|&>>?)(?:&(?:\d+|-))?$/.test(token)) {
        redirectTarget = !/&(?:\d+|-)$/.test(token);
        return token;
      }
      if (/^(?:&&|\|\||[|;&])$/.test(token)) {
        executable = true;
        redirectTarget = false;
        return token;
      }
      const quote = /^(?:"[^"\n]*"|'[^'\n]*')$/.test(token) ? token[0]! : "";
      const argument = quote ? token.slice(1, -1) : token;
      let replacement: string;
      if (executable && !redirectTarget) {
        replacement = executableName(argument);
        executable = false;
      } else {
        replacement = shellArgument(argument);
      }
      redirectTarget = false;
      return quote + replacement + quote;
    }).replace(/\b[A-Z][A-Z0-9_]*(?==)/g, (value) => value.toLowerCase());
  }
  function text(source: string, offsets?: number[]): string {
    let previousEnd = 0;
    let delta = 0;
    const output = source.replace(/(`{3,}|~{3,})([^\n]*)\n([\s\S]*?)\1|`([^`\n]*)`|https?:\/\/[^\s)\]>]+|[\w.+%-]+@[\w.-]+\.[a-z]+|(?:[A-Za-z]:[\\/]|[\\/]|[a-zA-Z0-9.-][\w.-]*[\\/])[^\s`"'<>|)\][*]*|\b[A-Z][A-Z0-9_]*[ \t]*=[ \t]*[^\s]+|[\p{L}]+|\d+|[^\x00-\x7f]/gu,
      (token: string, fence: string | undefined, language: string | undefined, body: string | undefined, inline: string | undefined, offset: number) => {
        const replacement = replaceToken(token, fence, language, body, inline);
        if (offsets) {
          for (let index = previousEnd; index <= offset; index++) offsets[index] = index + delta;
          for (let index = 1; index <= token.length; index++) {
            offsets[offset + index] = offset + delta + (/^https?:/.test(token) ? replacement.length : Math.floor(index * replacement.length / token.length));
          }
        }
        previousEnd = offset + token.length;
        delta += replacement.length - token.length;
        return replacement;
      });
    if (offsets) for (let index = previousEnd; index <= source.length; index++) offsets[index] = index + delta;
    if (offsets) {
      for (let index = 0; index < offsets.length; index++) {
        let boundary = offsets[index]!;
        while (output[boundary] === "/" || output[boundary] === "\\") boundary++;
        offsets[index] = boundary;
      }
    }
    return output;
  }
  function replaceToken(token: string, fence: string | undefined, language: string | undefined, body: string | undefined, inline: string | undefined): string {
        if (fence !== undefined) return `${fence}${fenceLanguage(language)}\n${command(body ?? "")}${fence}`;
        if (inline !== undefined) return `\`${command(inline)}\``;
        const delimiters = token.match(/[*_]+$/)?.[0] ?? "";
        const content = token.slice(0, token.length - delimiters.length);
        if (/^https?:/.test(token)) return `https://example.test/${word("sample")}${delimiters}`;
        if (token.includes("@") || token.includes("=")) return token.split(/(\s+)/).map((part) => /^\s+$/.test(part) ? part : word("sample")).join("");
        if (/[\\/]/.test(token)) return path(content) + delimiters;
        if (/^\d+$/.test(token)) return token.split("").map((digit, index) => String((Number(digit) + 1 + Number.parseInt(digest("digit", `${token}:${index}`).slice(0, 2), 16) % 9) % 10)).join("");
        return /\p{L}/u.test(token) ? word(token) : "o".repeat(token.length);
  }
  function fenceLanguage(language: string | undefined): string {
    return language && /^(?:sh|bash|ts|tsx|js|json|sql|py|css|md)$/.test(language) ? language : "";
  }
  return { text, command, path };
}

import { stdin as input, stdout as output } from "node:process";
import { emitKeypressEvents, type Key } from "node:readline";
import { createInterface } from "node:readline/promises";
import { c } from "@devpass/cli-core";

export function isInteractiveTty(): boolean {
  return Boolean(input.isTTY && output.isTTY);
}

export interface MultiSelectChoice<T extends string> {
  value: T;
  label: string;
  badge?: string;
  description?: string;
  checked?: boolean;
}

export interface SelectChoice<T extends string> {
  value: T;
  label: string;
  description?: string;
}

function clearRenderedLines(lineCount: number): void {
  if (lineCount <= 0) return;
  output.write(`\x1b[${lineCount}A`);
  output.write("\x1b[0J");
}

function renderMultiSelect<T extends string>(
  title: string,
  hint: string,
  choices: MultiSelectChoice<T>[],
  selected: Set<number>,
  cursor: number,
): number {
  const lines: string[] = [
    `${c.bold(title)} ${c.dim(`(${hint})`)}`,
    ...choices.map((choice, idx) => {
      const isFocused = idx === cursor;
      const isChecked = selected.has(idx);
      const pointer = isFocused ? c.cyan("❯") : " ";
      const checkbox = isChecked ? c.green("[x]") : c.dim("[ ]");
      const label = isFocused ? c.bold(choice.label) : choice.label;
      const badge = choice.badge ? ` ${c.dim(`[${choice.badge}]`)}` : "";
      const desc = choice.description ? ` ${c.dim(`— ${choice.description}`)}` : "";
      return ` ${pointer} ${checkbox} ${label}${badge}${desc}`;
    }),
  ];
  output.write(`${lines.join("\n")}\n`);
  return lines.length;
}

function renderSelect<T extends string>(
  title: string,
  hint: string,
  choices: SelectChoice<T>[],
  cursor: number,
): number {
  const lines: string[] = [
    `${c.bold(title)} ${c.dim(`(${hint})`)}`,
    ...choices.map((choice, idx) => {
      const isFocused = idx === cursor;
      const pointer = isFocused ? c.cyan("❯") : " ";
      const label = isFocused ? c.bold(choice.label) : choice.label;
      const desc = choice.description ? ` ${c.dim(`— ${choice.description}`)}` : "";
      return ` ${pointer} ${label}${desc}`;
    }),
  ];
  output.write(`${lines.join("\n")}\n`);
  return lines.length;
}

async function promptMultiSelectFallback<T extends string>(
  title: string,
  choices: MultiSelectChoice<T>[],
): Promise<T[] | null> {
  console.log(c.bold(title));
  choices.forEach((choice, idx) => {
    const mark = choice.checked ? "*" : " ";
    const badge = choice.badge ? ` [${choice.badge}]` : "";
    const desc = choice.description ? ` — ${choice.description}` : "";
    console.log(`  ${idx + 1}. [${mark}] ${choice.label}${badge}${desc}`);
  });

  const rl = createInterface({ input, output });
  try {
    const answer = (
      await rl.question("Выберите номера через запятую (Enter — по умолчанию, q — отмена): ")
    )
      .trim()
      .toLowerCase();

    if (!answer) {
      return choices.filter((ch) => Boolean(ch.checked)).map((ch) => ch.value);
    }
    if (answer === "q" || answer === "none" || answer === "cancel") {
      return null;
    }
    if (answer === "all" || answer === "*") {
      return choices.map((ch) => ch.value);
    }

    const picked = new Set<T>();
    for (const part of answer.split(/[\s,]+/)) {
      const num = Number.parseInt(part, 10);
      if (Number.isFinite(num) && num >= 1 && num <= choices.length) {
        const ch = choices[num - 1];
        if (ch) picked.add(ch.value);
      }
    }
    return [...picked];
  } finally {
    rl.close();
  }
}

async function promptSelectFallback<T extends string>(
  title: string,
  choices: SelectChoice<T>[],
  defaultIndex: number,
): Promise<T | null> {
  console.log(c.bold(title));
  choices.forEach((choice, idx) => {
    const desc = choice.description ? ` — ${choice.description}` : "";
    console.log(`  ${idx + 1}. ${choice.label}${desc}`);
  });

  const rl = createInterface({ input, output });
  try {
    const answer = (
      await rl.question(
        `Выберите номер [1-${choices.length}, Enter = ${defaultIndex + 1}, q — отмена]: `,
      )
    )
      .trim()
      .toLowerCase();

    if (!answer) {
      return choices[defaultIndex]?.value ?? null;
    }
    if (answer === "q" || answer === "cancel") {
      return null;
    }
    const num = Number.parseInt(answer, 10);
    if (Number.isFinite(num) && num >= 1 && num <= choices.length) {
      return choices[num - 1]?.value ?? null;
    }
    return null;
  } finally {
    rl.close();
  }
}

export async function promptMultiSelect<T extends string>(options: {
  title: string;
  hint?: string;
  choices: MultiSelectChoice<T>[];
}): Promise<T[] | null> {
  const { choices } = options;
  if (choices.length === 0) return [];

  if (!isInteractiveTty()) {
    return promptMultiSelectFallback(options.title, choices);
  }

  const hint = options.hint ?? "↑/↓ перемещение · пробел выбор · a всё · Enter готово · Esc отмена";
  const selected = new Set<number>();
  choices.forEach((choice, idx) => {
    if (choice.checked) selected.add(idx);
  });

  let cursor = 0;
  let renderedLines = 0;

  emitKeypressEvents(input);
  const wasRaw = input.isRaw;
  input.setRawMode(true);
  input.resume();
  output.write("\x1b[?25l");

  return new Promise<T[] | null>((resolve) => {
    const cleanup = () => {
      input.removeListener("keypress", onKeypress);
      output.write("\x1b[?25h");
      if (input.isTTY) {
        input.setRawMode(Boolean(wasRaw));
      }
      input.pause();
    };

    const redraw = () => {
      clearRenderedLines(renderedLines);
      renderedLines = renderMultiSelect(options.title, hint, choices, selected, cursor);
    };

    const finish = (result: T[] | null) => {
      clearRenderedLines(renderedLines);
      cleanup();
      if (result !== null) {
        const pickedLabels = choices.filter((_, idx) => selected.has(idx)).map((ch) => ch.label);
        const summary = pickedLabels.length > 0 ? c.cyan(pickedLabels.join(", ")) : c.dim("ничего");
        console.log(`${c.green("?")} ${c.bold(options.title)}: ${summary}`);
      }
      resolve(result);
    };

    const onKeypress = (str: string, key: Key) => {
      if (key.ctrl && key.name === "c") {
        finish(null);
        return;
      }
      if (key.name === "escape" || key.name === "q") {
        finish(null);
        return;
      }
      if (key.name === "return" || key.name === "enter") {
        const values = choices.filter((_, idx) => selected.has(idx)).map((ch) => ch.value);
        finish(values);
        return;
      }
      if (key.name === "up" || key.name === "k") {
        cursor = (cursor - 1 + choices.length) % choices.length;
        redraw();
        return;
      }
      if (key.name === "down" || key.name === "j") {
        cursor = (cursor + 1) % choices.length;
        redraw();
        return;
      }
      if (key.name === "space" || str === " ") {
        if (selected.has(cursor)) {
          selected.delete(cursor);
        } else {
          selected.add(cursor);
        }
        redraw();
        return;
      }
      if (key.name === "a" || str === "a" || str === "а") {
        if (selected.size === choices.length) {
          selected.clear();
        } else {
          for (let idx = 0; idx < choices.length; idx++) {
            selected.add(idx);
          }
        }
        redraw();
      }
    };

    renderedLines = renderMultiSelect(options.title, hint, choices, selected, cursor);
    input.on("keypress", onKeypress);
  });
}

export async function promptSelect<T extends string>(options: {
  title: string;
  hint?: string;
  choices: SelectChoice<T>[];
  defaultIndex?: number;
}): Promise<T | null> {
  const { choices } = options;
  if (choices.length === 0) return null;

  const defaultIndex = Math.max(0, Math.min(choices.length - 1, options.defaultIndex ?? 0));

  if (!isInteractiveTty()) {
    return promptSelectFallback(options.title, choices, defaultIndex);
  }

  const hint = options.hint ?? "↑/↓ перемещение · Enter выбор · Esc отмена";
  let cursor = defaultIndex;
  let renderedLines = 0;

  emitKeypressEvents(input);
  const wasRaw = input.isRaw;
  input.setRawMode(true);
  input.resume();
  output.write("\x1b[?25l");

  return new Promise<T | null>((resolve) => {
    const cleanup = () => {
      input.removeListener("keypress", onKeypress);
      output.write("\x1b[?25h");
      if (input.isTTY) {
        input.setRawMode(Boolean(wasRaw));
      }
      input.pause();
    };

    const redraw = () => {
      clearRenderedLines(renderedLines);
      renderedLines = renderSelect(options.title, hint, choices, cursor);
    };

    const finish = (result: T | null) => {
      clearRenderedLines(renderedLines);
      cleanup();
      if (result !== null) {
        const picked = choices.find((ch) => ch.value === result);
        console.log(`${c.green("?")} ${c.bold(options.title)}: ${c.cyan(picked?.label ?? result)}`);
      }
      resolve(result);
    };

    const onKeypress = (_str: string, key: Key) => {
      if (key.ctrl && key.name === "c") {
        finish(null);
        return;
      }
      if (key.name === "escape" || key.name === "q") {
        finish(null);
        return;
      }
      if (key.name === "return" || key.name === "enter") {
        finish(choices[cursor]?.value ?? null);
        return;
      }
      if (key.name === "up" || key.name === "k") {
        cursor = (cursor - 1 + choices.length) % choices.length;
        redraw();
        return;
      }
      if (key.name === "down" || key.name === "j") {
        cursor = (cursor + 1) % choices.length;
        redraw();
      }
    };

    renderedLines = renderSelect(options.title, hint, choices, cursor);
    input.on("keypress", onKeypress);
  });
}

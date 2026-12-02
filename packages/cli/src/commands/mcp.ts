import { access } from "node:fs/promises";
import { join } from "node:path";
import { c, resolveAuthUrl, runUnifiedLogin } from "@devpass/cli-core";
import { resolveAuthToken } from "../config.js";
import type { CommonFlags } from "../context.js";
import {
  type ApplyMcpClientResult,
  applyMcpClientConfig,
  detectMcpClients,
  inspectMcpClient,
  MCP_CLIENT_IDS,
  type McpClientId,
  type McpClientInspection,
  type McpScope,
  parseClientList,
  type RemoveMcpClientResult,
  removeMcpClientConfig,
} from "../mcp-clients.js";
import { isInteractiveTty, promptMultiSelect, promptSelect } from "../prompts.js";

export interface McpFlags extends CommonFlags {
  client?: string;
  all?: boolean;
  scope?: string;
  yes?: boolean;
  dryRun?: boolean;
}

function parseScopeFlag(raw?: string): McpScope | undefined {
  if (!raw) return undefined;
  const normalized = raw.trim().toLowerCase();
  if (normalized === "user" || normalized === "global") return "user";
  if (normalized === "project" || normalized === "local") return "project";
  throw new Error(`Некорректный --scope "${raw}". Допустимые значения: user, project.`);
}

async function pathExists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

async function resolveTargetToken(flags: McpFlags): Promise<string> {
  const existing = await resolveAuthToken(flags.token);
  if (existing) return existing;

  if (flags.json) {
    throw new Error(
      "Вы не авторизованы. Выполните `devpass login` или передайте `--token <dp_live_...>`.",
    );
  }

  const loginRes = await runUnifiedLogin({
    client: "devpass",
    title: "Авторизация в DevPass",
    noBrowser: flags.noBrowser,
    authUrl: resolveAuthUrl(flags.authUrl),
  });
  return loginRes.token;
}

async function runMcpSetup(flags: McpFlags): Promise<void> {
  const explicitScope = parseScopeFlag(flags.scope);
  const token = await resolveTargetToken(flags);

  const initialScope: McpScope = explicitScope ?? "user";
  const inspections = await detectMcpClients({ scope: initialScope });

  let selectedClients: McpClientId[];
  if (flags.all) {
    selectedClients = [...MCP_CLIENT_IDS];
  } else if (flags.client) {
    selectedClients = parseClientList(flags.client);
  } else if (flags.yes || flags.json || !isInteractiveTty()) {
    const detected = inspections.filter((item) => item.detected).map((item) => item.id);
    if (detected.length === 0) {
      throw new Error(
        "Не удалось автоматически обнаружить установленные клиенты (Claude Code, Cursor, Windsurf, Cline, Roo). Укажите их явно через `--client cursor,claude` или `--all`.",
      );
    }
    selectedClients = detected;
  } else {
    const hasAnyDetected = inspections.some((item) => item.detected);
    const picked = await promptMultiSelect<McpClientId>({
      title: "Выберите AI-клиенты для подключения @devpass/mcp",
      choices: inspections.map((item) => {
        const badges: string[] = [];
        if (item.detected) badges.push("обнаружен");
        if (item.configured) badges.push("уже настроен");
        return {
          value: item.id,
          label: item.label,
          badge: badges.length > 0 ? badges.join(", ") : undefined,
          description: item.configPath,
          checked: hasAnyDetected ? item.detected : item.id === "claude" || item.id === "cursor",
        };
      }),
    });

    if (picked === null) {
      console.log(c.dim("Настройка MCP отменена."));
      return;
    }
    if (picked.length === 0) {
      console.log(c.dim("Не выбрано ни одного клиента."));
      return;
    }
    selectedClients = picked;
  }

  let chosenScope: McpScope = initialScope;
  const hasProjectCapable = selectedClients.some((id) => id === "claude" || id === "cursor");
  if (!explicitScope && !flags.yes && !flags.json && hasProjectCapable && isInteractiveTty()) {
    const pickedScope = await promptSelect<McpScope>({
      title: "Область сохранения конфигурации",
      defaultIndex: 0,
      choices: [
        {
          value: "user",
          label: "Глобально (для всех проектов)",
          description: "Записать в домашний конфиг клиента",
        },
        {
          value: "project",
          label: "Текущий проект",
          description: ".mcp.json / .cursor/mcp.json в текущей директории",
        },
      ],
    });
    if (pickedScope === null) {
      console.log(c.dim("Настройка MCP отменена."));
      return;
    }
    chosenScope = pickedScope;
  }

  const results: ApplyMcpClientResult[] = [];
  for (const clientId of selectedClients) {
    const res = await applyMcpClientConfig(clientId, {
      token,
      scope: chosenScope,
      dryRun: flags.dryRun,
    });
    results.push(res);
  }

  if (flags.json) {
    console.log(
      JSON.stringify(
        {
          ok: true,
          dryRun: Boolean(flags.dryRun),
          scope: chosenScope,
          clients: results,
        },
        null,
        2,
      ),
    );
    return;
  }

  const prefix = flags.dryRun ? `${c.yellow("[dry-run]")} ` : "";
  console.log("");
  for (const item of results) {
    const action = item.updatedExisting ? "обновлён" : "подключён";
    console.log(
      `${prefix}${c.green("✓")} ${c.bold(item.label)} ${action} → ${c.dim(item.configPath)}`,
    );
  }
  console.log(
    `\n${c.dim("Перезапустите выбранную IDE или сессию Claude Code, чтобы подхватить инструменты @devpass/mcp.")}`,
  );
}

async function collectAllInspections(explicitScope?: McpScope): Promise<McpClientInspection[]> {
  if (explicitScope === "project") {
    return detectMcpClients({ scope: "project", clients: ["claude", "cursor"] });
  }

  const userInspections = await detectMcpClients({ scope: "user" });
  if (explicitScope === "user") {
    return userInspections;
  }

  const cwd = process.cwd();
  const projectInspections: McpClientInspection[] = [];
  if (await pathExists(join(cwd, ".mcp.json"))) {
    projectInspections.push(await inspectMcpClient("claude", { scope: "project", cwd }));
  }
  if (await pathExists(join(cwd, ".cursor", "mcp.json"))) {
    projectInspections.push(await inspectMcpClient("cursor", { scope: "project", cwd }));
  }

  return [...userInspections, ...projectInspections];
}

async function runMcpStatus(flags: McpFlags): Promise<void> {
  const explicitScope = parseScopeFlag(flags.scope);
  const token = await resolveAuthToken(flags.token);
  const inspections = await collectAllInspections(explicitScope);

  if (flags.json) {
    console.log(
      JSON.stringify(
        {
          authenticated: Boolean(token),
          clients: inspections,
        },
        null,
        2,
      ),
    );
    return;
  }

  console.log(c.bold("Статус MCP-сервера @devpass/mcp"));
  console.log(
    `  Авторизация: ${token ? c.green("DEVPASS_TOKEN найден") : c.yellow("не выполнена (`devpass login`)")}`,
  );
  console.log("");

  for (const item of inspections) {
    const scopeSuffix = item.scope === "project" ? " [проект]" : "";
    const statusBadge = item.error
      ? c.red("ошибка JSON")
      : item.configured
        ? c.green("настроен")
        : item.detected
          ? c.yellow("обнаружен, не настроен")
          : c.dim("не найден");
    const tokenInfo = item.maskedToken ? c.dim(` · ${item.maskedToken}`) : "";
    console.log(`  ${(item.label + scopeSuffix).padEnd(26)} ${statusBadge}${tokenInfo}`);
    console.log(`    ${c.dim(item.configPath)}`);
    if (item.error) {
      console.log(`    ${c.red(item.error)}`);
    }
  }
}

async function runMcpRemove(flags: McpFlags): Promise<void> {
  const explicitScope = parseScopeFlag(flags.scope);
  const inspections = await collectAllInspections(explicitScope);
  const configured = inspections.filter((item) => item.configured);

  let targets = configured;
  if (flags.client) {
    const requestedIds = new Set(parseClientList(flags.client));
    targets = inspections.filter((item) => requestedIds.has(item.id));
  } else if (!flags.all && !flags.yes && !flags.json && isInteractiveTty()) {
    if (configured.length === 0) {
      console.log(c.dim("• Ни в одном клиенте не найдена запись @devpass/mcp."));
      return;
    }
    type TargetKey = `${McpClientId}:${McpScope}`;
    const keyMap = new Map<TargetKey, McpClientInspection>();
    const picked = await promptMultiSelect<TargetKey>({
      title: "Выберите клиенты для отключения @devpass/mcp",
      choices: configured.map((item) => {
        const key: TargetKey = `${item.id}:${item.scope}`;
        keyMap.set(key, item);
        return {
          value: key,
          label: item.scope === "project" ? `${item.label} (проект)` : item.label,
          description: item.configPath,
          checked: true,
        };
      }),
    });
    if (picked === null) {
      console.log(c.dim("Удаление отменено."));
      return;
    }
    targets = picked.flatMap((key) => {
      const item = keyMap.get(key);
      return item ? [item] : [];
    });
  }

  const results: RemoveMcpClientResult[] = [];
  for (const target of targets) {
    const res = await removeMcpClientConfig(target.id, {
      scope: target.scope,
      dryRun: flags.dryRun,
    });
    results.push(res);
  }

  if (flags.json) {
    console.log(
      JSON.stringify(
        {
          ok: true,
          dryRun: Boolean(flags.dryRun),
          clients: results,
        },
        null,
        2,
      ),
    );
    return;
  }

  const removedList = results.filter((r) => r.removed);
  if (removedList.length === 0) {
    console.log(c.dim("• Записи devpass в конфигурациях MCP не найдены."));
    return;
  }

  const prefix = flags.dryRun ? `${c.yellow("[dry-run]")} ` : "";
  for (const item of removedList) {
    console.log(
      `${prefix}${c.green("✓")} Удалён @devpass/mcp из ${c.bold(item.label)} (${c.dim(item.configPath)})`,
    );
  }
}

export async function runMcpCommand(
  subcommand: string | undefined,
  flags: McpFlags,
): Promise<void> {
  switch (subcommand) {
    case undefined:
    case "setup":
    case "init":
    case "add":
      await runMcpSetup(flags);
      break;

    case "status":
      await runMcpStatus(flags);
      break;

    case "remove":
    case "rm":
    case "reset":
    case "uninstall":
      await runMcpRemove(flags);
      break;

    default:
      throw new Error(
        `Неизвестная подкоманда \`mcp ${subcommand}\`. Доступны: setup, status, remove.`,
      );
  }
}

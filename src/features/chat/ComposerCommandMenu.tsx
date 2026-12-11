import { useEffect, useRef } from "react";
import {
  Activity,
  AtSign,
  Check,
  Cpu,
  Eraser,
  FileCode2,
  FileText,
  Folder,
  FolderOpen,
  Gauge,
  GitCompareArrows,
  Image as ImageIcon,
  Layers,
  Loader2,
  Minimize2,
  Paperclip,
  Palette,
  PenLine,
  PlusCircle,
  SearchCode,
  Settings,
  ShieldCheck,
  Sparkles,
  Square,
  Terminal,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import type { CustomSlashCommand, WorkspaceFileEntry } from "@/lib/ipc/types";
import { cn } from "@/lib/utils";
import { ComposerSlashIcon } from "./ComposerIcons";
import type {
  BuiltinSlashCommandId,
  SlashArgOption,
  SlashMenuItem,
} from "./slashCommands";

export type MentionMenuItem =
  | {
      kind: "file";
      id: string;
      entry: WorkspaceFileEntry;
    }
  | {
      kind: "skill";
      id: string;
      skill: CustomSlashCommand;
    };

export type ComposerMenuModel =
  | {
      mode: "slash";
      query: string;
      items: SlashMenuItem[];
    }
  | {
      mode: "slash-arg";
      command: string;
      query: string;
      items: SlashArgOption[];
    }
  | {
      mode: "mention";
      query: string;
      loading: boolean;
      hasWorkspace: boolean;
      items: MentionMenuItem[];
    };

interface ComposerCommandMenuProps {
  menu: ComposerMenuModel;
  activeIndex: number;
  onActiveIndexChange: (index: number) => void;
  onSelectSlash: (item: SlashMenuItem) => void;
  onSelectSlashArg: (option: SlashArgOption) => void;
  onSelectMention: (item: MentionMenuItem) => void;
}

const GROUP_LABELS: Record<SlashMenuItem["group"], string> = {
  agent: "Agent 任务",
  session: "会话操作",
  config: "模型与权限",
  view: "工作台视图",
  prompt: "自定义提示词",
  skill: "Skills",
};

function BuiltinCommandIcon({ id }: { id: BuiltinSlashCommandId }) {
  const cls = "h-3.5 w-3.5 shrink-0 text-graphite";
  switch (id) {
    case "review":
      return <SearchCode className={cls} />;
    case "compact":
      return <Minimize2 className={cls} />;
    case "init":
      return <FileCode2 className={cls} />;
    case "new":
      return <PlusCircle className={cls} />;
    case "rename":
      return <PenLine className={cls} />;
    case "stop":
      return <Square className={cls} />;
    case "clear":
      return <Eraser className={cls} />;
    case "attach":
      return <Paperclip className={cls} />;
    case "model":
      return <Cpu className={cls} />;
    case "effort":
      return <Gauge className={cls} />;
    case "approval":
      return <ShieldCheck className={cls} />;
    case "sandbox":
      return <Layers className={cls} />;
    case "diff":
      return <GitCompareArrows className={cls} />;
    case "runtime":
      return <Activity className={cls} />;
    case "theme":
      return <Palette className={cls} />;
    case "settings":
      return <Settings className={cls} />;
  }
}

function splitParentPath(relPath: string): { dir: string; base: string } {
  const clean = relPath.endsWith("/") ? relPath.slice(0, -1) : relPath;
  const slashIdx = clean.lastIndexOf("/");
  if (slashIdx < 0) {
    return { dir: "", base: relPath };
  }
  return {
    dir: clean.slice(0, slashIdx + 1),
    base: relPath.slice(slashIdx + 1),
  };
}

export function ComposerCommandMenu({
  menu,
  activeIndex,
  onActiveIndexChange,
  onSelectSlash,
  onSelectSlashArg,
  onSelectMention,
}: ComposerCommandMenuProps) {
  const listRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const container = listRef.current;
    if (!container) return;
    const activeEl = container.querySelector<HTMLElement>(
      `[data-menu-index="${activeIndex}"]`,
    );
    activeEl?.scrollIntoView?.({ block: "nearest" });
  }, [activeIndex, menu.mode, menu.items.length]);

  const ariaLabel =
    menu.mode === "slash"
      ? "Slash 命令菜单"
      : menu.mode === "slash-arg"
        ? "命令参数选项"
        : "@ 引用菜单";

  return (
    <div
      role="listbox"
      aria-label={ariaLabel}
      className="pointer-events-auto overflow-hidden rounded-[16px] border border-hairline bg-popover text-popover-foreground shadow-modal"
    >
      {/* Header */}
      <div className="flex items-center justify-between gap-2 border-b border-hairline/80 px-3 py-1.5 text-[11px] text-steel">
        <div className="flex min-w-0 items-center gap-1.5">
          {menu.mode === "mention" ? (
            <AtSign className="h-3.5 w-3.5 shrink-0 text-graphite" />
          ) : (
            <ComposerSlashIcon className="h-3.5 w-3.5 shrink-0 text-graphite" />
          )}
          <span className="truncate font-medium text-charcoal">
            {menu.mode === "slash"
              ? "Slash 命令"
              : menu.mode === "slash-arg"
                ? `/${menu.command} 参数`
                : "引用项目文件与 Skills"}
          </span>
          {menu.query && (
            <span className="truncate font-mono text-[10.5px] text-steel">
              · {menu.query}
            </span>
          )}
        </div>
        {menu.mode === "mention" && menu.loading && (
          <Loader2 className="h-3 w-3 shrink-0 animate-spin text-steel" />
        )}
      </div>

      {/* Scrollable Items */}
      <div ref={listRef} className="max-h-[268px] overflow-y-auto py-1">
        {menu.mode === "slash" &&
          (menu.items.length === 0 ? (
            <div className="px-3 py-5 text-center text-xs text-steel">
              未找到匹配的命令 “/{menu.query}”
            </div>
          ) : (
            menu.items.map((item, idx) => {
              const prev = idx > 0 ? menu.items[idx - 1] : null;
              const showGroup = !prev || prev.group !== item.group;
              const active = idx === activeIndex;
              return (
                <div key={item.id}>
                  {showGroup && (
                    <div
                      className={cn(
                        "px-3 pt-1.5 pb-1 text-[10.5px] font-medium text-steel",
                        idx > 0 && "mt-1 border-t border-hairline/60 pt-2",
                      )}
                    >
                      {GROUP_LABELS[item.group]}
                    </div>
                  )}
                  <button
                    type="button"
                    role="option"
                    aria-selected={active}
                    data-menu-index={idx}
                    onMouseDown={(e) => e.preventDefault()}
                    onMouseEnter={() => onActiveIndexChange(idx)}
                    onClick={() => onSelectSlash(item)}
                    className={cn(
                      "flex w-full cursor-pointer items-center justify-between gap-3 px-3 py-1.5 text-left transition-colors",
                      active
                        ? "bg-soft-cloud text-ink"
                        : "text-charcoal hover:bg-soft-cloud/70",
                    )}
                  >
                    <div className="flex min-w-0 items-center gap-2.5">
                      <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-[6px] bg-soft-cloud/80">
                        {item.kind === "builtin" ? (
                          <BuiltinCommandIcon id={item.name} />
                        ) : item.kind === "skill" ? (
                          <Sparkles className="h-3.5 w-3.5 shrink-0 text-graphite" />
                        ) : (
                          <Terminal className="h-3.5 w-3.5 shrink-0 text-graphite" />
                        )}
                      </span>
                      <div className="min-w-0">
                        <div className="flex items-center gap-1.5">
                          <span className="font-mono text-[12.5px] font-medium text-ink">
                            /{item.name}
                          </span>
                          {"argumentHint" in item && item.argumentHint && (
                            <span className="truncate font-mono text-[11px] text-steel">
                              {item.argumentHint}
                            </span>
                          )}
                        </div>
                        <div className="truncate text-[11.5px] text-steel">
                          {item.description}
                        </div>
                      </div>
                    </div>

                    {item.kind === "prompt" && (
                      <Badge
                        variant="code"
                        className="shrink-0 px-1.5 py-0 text-[9.5px]"
                      >
                        {item.command.source === "project_prompt"
                          ? "项目 Prompt"
                          : "Prompt"}
                      </Badge>
                    )}
                    {item.kind === "skill" && (
                      <Badge
                        variant="code"
                        className="shrink-0 px-1.5 py-0 text-[9.5px]"
                      >
                        {item.command.source === "project_skill"
                          ? "项目 Skill"
                          : "Skill"}
                      </Badge>
                    )}
                  </button>
                </div>
              );
            })
          ))}

        {menu.mode === "slash-arg" &&
          (menu.items.length === 0 ? (
            <div className="px-3 py-5 text-center text-xs text-steel">
              无匹配选项，按 Enter 可直接使用输入值
            </div>
          ) : (
            menu.items.map((opt, idx) => {
              const active = idx === activeIndex;
              return (
                <button
                  key={opt.value}
                  type="button"
                  role="option"
                  aria-selected={active}
                  data-menu-index={idx}
                  onMouseDown={(e) => e.preventDefault()}
                  onMouseEnter={() => onActiveIndexChange(idx)}
                  onClick={() => onSelectSlashArg(opt)}
                  className={cn(
                    "flex w-full cursor-pointer items-center justify-between gap-3 px-3 py-2 text-left transition-colors",
                    active
                      ? "bg-soft-cloud text-ink"
                      : "text-charcoal hover:bg-soft-cloud/70",
                  )}
                >
                  <div className="min-w-0">
                    <div className="truncate font-mono text-[12.5px] font-medium text-ink">
                      {opt.label}
                    </div>
                    <div className="truncate text-[11.5px] text-steel">
                      {opt.description}
                    </div>
                  </div>
                  {opt.active && (
                    <Check className="h-3.5 w-3.5 shrink-0 text-ink" />
                  )}
                </button>
              );
            })
          ))}

        {menu.mode === "mention" &&
          (menu.items.length === 0 ? (
            <div className="px-3 py-5 text-center text-xs text-steel">
              {menu.loading
                ? "正在检索工作区文件…"
                : !menu.hasWorkspace
                  ? "请先在左侧选择项目目录以引用工作区文件"
                  : menu.query
                    ? `未找到匹配 “@${menu.query}” 的文件或 Skill`
                    : "当前工作区暂无可引用的文件"}
            </div>
          ) : (
            menu.items.map((item, idx) => {
              const prev = idx > 0 ? menu.items[idx - 1] : null;
              const showSection = !prev || prev.kind !== item.kind;
              const active = idx === activeIndex;

              if (item.kind === "skill") {
                return (
                  <div key={item.id}>
                    {showSection && (
                      <div
                        className={cn(
                          "px-3 pt-1.5 pb-1 text-[10.5px] font-medium text-steel",
                          idx > 0 && "mt-1 border-t border-hairline/60 pt-2",
                        )}
                      >
                        Skills
                      </div>
                    )}
                    <button
                      type="button"
                      role="option"
                      aria-selected={active}
                      data-menu-index={idx}
                      onMouseDown={(e) => e.preventDefault()}
                      onMouseEnter={() => onActiveIndexChange(idx)}
                      onClick={() => onSelectMention(item)}
                      className={cn(
                        "flex w-full cursor-pointer items-center justify-between gap-3 px-3 py-1.5 text-left transition-colors",
                        active
                          ? "bg-soft-cloud text-ink"
                          : "text-charcoal hover:bg-soft-cloud/70",
                      )}
                    >
                      <div className="flex min-w-0 items-center gap-2.5">
                        <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-[6px] bg-soft-cloud/80">
                          <Sparkles className="h-3.5 w-3.5 shrink-0 text-graphite" />
                        </span>
                        <div className="min-w-0">
                          <div className="truncate font-mono text-[12.5px] font-medium text-ink">
                            @{item.skill.name}
                          </div>
                          <div className="truncate text-[11.5px] text-steel">
                            {item.skill.description}
                          </div>
                        </div>
                      </div>
                      <Badge
                        variant="code"
                        className="shrink-0 px-1.5 py-0 text-[9.5px]"
                      >
                        Skill
                      </Badge>
                    </button>
                  </div>
                );
              }

              const { dir, base } = splitParentPath(item.entry.relPath);
              const FileIcon =
                item.entry.kind === "directory"
                  ? active
                    ? FolderOpen
                    : Folder
                  : item.entry.kind === "image"
                    ? ImageIcon
                    : FileText;

              return (
                <div key={item.id}>
                  {showSection && (
                    <div
                      className={cn(
                        "px-3 pt-1.5 pb-1 text-[10.5px] font-medium text-steel",
                        idx > 0 && "mt-1 border-t border-hairline/60 pt-2",
                      )}
                    >
                      工作区文件
                    </div>
                  )}
                  <button
                    type="button"
                    role="option"
                    aria-selected={active}
                    data-menu-index={idx}
                    onMouseDown={(e) => e.preventDefault()}
                    onMouseEnter={() => onActiveIndexChange(idx)}
                    onClick={() => onSelectMention(item)}
                    className={cn(
                      "flex w-full cursor-pointer items-center justify-between gap-3 px-3 py-1.5 text-left transition-colors",
                      active
                        ? "bg-soft-cloud text-ink"
                        : "text-charcoal hover:bg-soft-cloud/70",
                    )}
                  >
                    <div className="flex min-w-0 items-center gap-2.5">
                      <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-[6px] bg-soft-cloud/80">
                        <FileIcon className="h-3.5 w-3.5 shrink-0 text-graphite" />
                      </span>
                      <div className="min-w-0">
                        <div className="truncate font-mono text-[12.5px] font-medium text-ink">
                          {base}
                        </div>
                        {dir && (
                          <div className="truncate font-mono text-[11px] text-steel">
                            {dir}
                          </div>
                        )}
                      </div>
                    </div>
                    {item.entry.kind === "directory" ? (
                      <Badge
                        variant="code"
                        className="shrink-0 px-1.5 py-0 text-[9.5px]"
                      >
                        目录
                      </Badge>
                    ) : item.entry.kind === "image" ? (
                      <Badge
                        variant="code"
                        className="shrink-0 px-1.5 py-0 text-[9.5px]"
                      >
                        图片
                      </Badge>
                    ) : null}
                  </button>
                </div>
              );
            })
          ))}
      </div>

      {/* Keyboard Hints Footer */}
      <div className="flex items-center justify-between border-t border-hairline/70 bg-soft-cloud/35 px-3 py-1 text-[10.5px] text-steel">
        <span>↑↓ 选择 · Enter 确认 · Tab 补全</span>
        <span>Esc 关闭</span>
      </div>
    </div>
  );
}

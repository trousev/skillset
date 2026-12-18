import type { AssistantMessage, Context, Message, UserMessage } from "@earendil-works/pi-ai";
import {
  convertToLlm,
  getMarkdownTheme,
  type ExtensionAPI,
  type ExtensionCommandContext,
  type Theme,
} from "@earendil-works/pi-coding-agent";
import {
  Box,
  Key,
  Markdown,
  Text,
  matchesKey,
  truncateToWidth,
  visibleWidth,
  type Component,
  type TUI,
} from "@earendil-works/pi-tui";

const ENTRY_TYPE = "btw";
const USAGE = "Usage: /btw <your question>";

const SIDE_QUESTION_SYSTEM_PROMPT = [
  "This is a side question from the user. You are a separate instance, answering beside the conversation above. That conversation carries on by itself without this question or your answer, so do not continue its work.",
  "You have no tools available. Answer the side question directly, using the conversation above as context when relevant.",
].join(" ");

interface BtwEntry {
  question: string;
  answer: string;
  provider?: string;
  model?: string;
  timestamp: number;
}

type OverlayStatus = "loading" | "done" | "error" | "cancelled";

const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function extractAssistantText(message: AssistantMessage): string {
  return message.content
    .filter((part): part is { type: "text"; text: string } => part.type === "text")
    .map((part) => part.text)
    .join("");
}

function padToWidth(line: string, width: number): string {
  const clipped = truncateToWidth(line, width);
  const padding = Math.max(0, width - visibleWidth(clipped));
  return clipped + " ".repeat(padding);
}

function buildSideQuestionMessages(ctx: ExtensionCommandContext, question: string): Message[] {
  // buildSessionProjection() follows the current leaf and honours compaction and
  // context edits. Custom entries (including our own /btw history) never enter it.
  const projection = ctx.sessionManager.buildSessionProjection();
  const conversation = convertToLlm(projection.messages).filter((message) => message.role !== "system");
  const sideQuestion: UserMessage = {
    role: "user",
    content: [{ type: "text", text: question }],
    timestamp: Date.now(),
  };
  return [...conversation, sideQuestion];
}

class BtwOverlay implements Component {
  private answer = "";
  private status: OverlayStatus = "loading";
  private error = "";
  private scrollOffset = 0;
  private followEnd = true;
  private maxScroll = 0;
  private pageHeight = 1;
  private spinnerFrame = 0;
  private timer: ReturnType<typeof setInterval> | undefined;
  private disposed = false;
  private readonly markdown: Markdown;
  private readonly spinnerFrames = SPINNER;
  private readonly tui: TUI;
  private readonly theme: Theme;
  private readonly question: string;
  private readonly modelLabel: string;
  private readonly onClose: () => void;
  private readonly abortRequest: () => void;

  constructor(
    tui: TUI,
    theme: Theme,
    question: string,
    modelLabel: string,
    onClose: () => void,
    abortRequest: () => void,
  ) {
    this.tui = tui;
    this.theme = theme;
    this.question = question;
    this.modelLabel = modelLabel;
    this.onClose = onClose;
    this.abortRequest = abortRequest;
    this.markdown = new Markdown("", 1, 0, getMarkdownTheme());
    this.timer = setInterval(() => {
      this.spinnerFrame = (this.spinnerFrame + 1) % this.spinnerFrames.length;
      this.tui.requestRender();
    }, 120);
    this.timer.unref?.();
  }

  private stopTimer(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  appendText(delta: string): void {
    if (this.disposed || !delta) return;
    this.answer += delta;
    this.markdown.setText(this.answer);
    this.tui.requestRender();
  }

  finish(answer: string): void {
    if (this.disposed) return;
    this.answer = answer;
    this.status = "done";
    this.markdown.setText(answer);
    this.stopTimer();
    this.tui.requestRender();
  }

  fail(message: string): void {
    if (this.disposed) return;
    this.status = "error";
    this.error = message;
    this.stopTimer();
    this.tui.requestRender();
  }

  cancel(): void {
    if (this.disposed) return;
    this.status = "cancelled";
    this.stopTimer();
    this.tui.requestRender();
  }

  private scrollTo(next: number): void {
    const clamped = Math.max(0, Math.min(this.maxScroll, next));
    if (clamped === this.scrollOffset) return;
    this.scrollOffset = clamped;
    this.followEnd = clamped >= this.maxScroll;
    this.tui.requestRender();
  }

  handleInput(data: string): void {
    if (matchesKey(data, Key.escape) || matchesKey(data, Key.ctrl("c"))) {
      this.onClose();
      return;
    }
    if (matchesKey(data, Key.enter) || matchesKey(data, Key.return)) {
      if (this.status !== "loading") this.onClose();
      return;
    }
    if (matchesKey(data, Key.up) || matchesKey(data, "k")) {
      this.scrollTo(this.scrollOffset - 1);
    } else if (matchesKey(data, Key.down) || matchesKey(data, "j")) {
      this.scrollTo(this.scrollOffset + 1);
    } else if (matchesKey(data, Key.pageUp)) {
      this.scrollTo(this.scrollOffset - this.pageHeight);
    } else if (matchesKey(data, Key.pageDown) || matchesKey(data, Key.space)) {
      this.scrollTo(this.scrollOffset + this.pageHeight);
    } else if (matchesKey(data, Key.home)) {
      this.scrollTo(0);
    } else if (matchesKey(data, Key.end)) {
      this.scrollTo(this.maxScroll);
    }
  }

  invalidate(): void {
    this.markdown.invalidate();
  }

  dispose(): void {
    this.disposed = true;
    this.stopTimer();
    this.abortRequest();
  }

  render(width: number): string[] {
    const innerWidth = Math.max(4, width - 2);
    const maxOverlayHeight = Math.max(8, Math.min(24, Math.floor(this.tui.terminal.rows * 0.75)));
    const bodyHeight = Math.max(3, maxOverlayHeight - 5);

    const bodyLines: string[] = [];
    if (this.status === "error") {
      const text = this.theme.fg("error", this.error || "The side question failed.");
      bodyLines.push(...new Text(text, 1, 0).render(innerWidth));
    } else if (this.status === "cancelled") {
      bodyLines.push(this.theme.fg("dim", " Cancelled."));
    } else if (!this.answer) {
      const spinner = this.spinnerFrames[this.spinnerFrame % this.spinnerFrames.length];
      bodyLines.push(this.theme.fg("dim", ` ${spinner} Waiting for ${this.modelLabel}…`));
    } else {
      this.markdown.setText(this.answer);
      bodyLines.push(...this.markdown.render(innerWidth));
    }

    const maxScroll = Math.max(0, bodyLines.length - bodyHeight);
    if (this.followEnd) this.scrollOffset = maxScroll;
    this.scrollOffset = Math.max(0, Math.min(maxScroll, this.scrollOffset));
    this.maxScroll = maxScroll;
    this.pageHeight = Math.max(1, bodyHeight - 1);

    const visibleBody = bodyLines.slice(this.scrollOffset, this.scrollOffset + bodyHeight);
    const border = (text: string) => this.theme.fg("border", text);
    const row = (content: string) => `${border("│")}${padToWidth(content, innerWidth)}${border("│")}`;

    const questionLine = truncateToWidth(oneLine(this.question), Math.max(1, innerWidth - 4));
    const title = ` ${this.theme.fg("accent", this.theme.bold("btw"))} ${this.theme.fg("dim", `· ${this.modelLabel}`)}`;
    const questionRow = ` ${this.theme.fg("muted", "Q:")} ${questionLine}`;

    const spinner = this.spinnerFrames[this.spinnerFrame % this.spinnerFrames.length];
    let footer: string;
    if (this.status === "loading") {
      footer = ` ${spinner} ${this.theme.fg("dim", `asking ${this.modelLabel}… · Esc cancel`)}`;
    } else {
      const parts: string[] = [];
      if (maxScroll > 0) {
        parts.push(`↑↓ PgUp/PgDn scroll (${this.scrollOffset + 1}-${Math.min(bodyLines.length, this.scrollOffset + bodyHeight)}/${bodyLines.length})`);
      }
      parts.push("Enter/Esc close");
      footer = ` ${this.theme.fg("dim", parts.join(" · "))}`;
    }

    const top = border(`╭${"─".repeat(innerWidth)}╮`);
    const bottom = border(`╰${"─".repeat(innerWidth)}╯`);

    return [
      top,
      row(title),
      row(questionRow),
      ...visibleBody.map((line) => row(line)),
      row(footer),
      bottom,
    ];
  }
}

export default function (pi: ExtensionAPI) {
  let activeRun: AbortController | undefined;

  pi.registerEntryRenderer<BtwEntry>(ENTRY_TYPE, (entry, { expanded, keyHint }, theme) => {
    const data = entry.data;
    if (!data) return undefined;

    const box = new Box(1, 1, (text) => theme.bg("customMessageBg", text));
    const model = data.model ? ` · ${data.model}` : "";
    const hint = expanded ? "" : ` (${keyHint("app.tools.expand", "to view full answer")})`;

    box.addChild(new Text(`${theme.fg("accent", theme.bold("btw"))}${theme.fg("dim", model)}`, 0, 0));
    box.addChild(new Text(`${theme.fg("muted", "Q:")} ${data.question}`, 0, 0));

    if (expanded) {
      box.addChild(new Markdown(data.answer, 0, 1, getMarkdownTheme()));
    } else {
      const preview = oneLine(data.answer);
      const clipped = preview.length > 200 ? `${preview.slice(0, 199).trimEnd()}…` : preview;
      box.addChild(new Text(`${theme.fg("text", clipped)}${theme.fg("dim", hint)}`, 0, 0));
    }

    return box;
  });

  pi.registerCommand("btw", {
    description: "Ask a side question about the current conversation without touching it",
    handler: async (args, ctx) => {
      const question = args.trim();
      if (!question) {
        ctx.ui.notify(USAGE, "warning");
        return;
      }
      if (activeRun) {
        ctx.ui.notify("A /btw question is already running. Close its panel or press Esc to cancel it first.", "warning");
        return;
      }
      if (ctx.mode !== "tui") {
        ctx.ui.notify("/btw requires interactive TUI mode.", "error");
        return;
      }
      const model = ctx.model;
      if (!model) {
        ctx.ui.notify("No model selected. Pick a model with /model first.", "error");
        return;
      }
      if (!ctx.modelRegistry.hasConfiguredAuth(model)) {
        ctx.ui.notify(`No authentication configured for ${model.provider}/${model.id}.`, "warning");
        return;
      }

      let messages: Message[];
      try {
        messages = buildSideQuestionMessages(ctx, question);
      } catch (error) {
        ctx.ui.notify(`Could not read conversation context: ${error instanceof Error ? error.message : String(error)}`, "error");
        return;
      }

      const context: Context = {
        systemPrompt: SIDE_QUESTION_SYSTEM_PROMPT,
        messages,
      };
      const modelLabel = `${model.provider}/${model.id}`;

      const controller = new AbortController();
      activeRun = controller;

      const onParentAbort = () => controller.abort();
      if (ctx.signal?.aborted) controller.abort();
      else ctx.signal?.addEventListener("abort", onParentAbort, { once: true });

      try {
        await ctx.ui.custom<undefined>(
          (tui, theme, _keybindings, done) => {
            let closed = false;
            const close = () => {
              if (closed) return;
              closed = true;
              controller.abort();
              done(undefined);
            };
            const component = new BtwOverlay(
              tui,
              theme,
              question,
              modelLabel,
              close,
              () => controller.abort(),
            );

            void (async () => {
              try {
                const stream = ctx.modelRegistry.streamSimple(model, context, {
                  signal: controller.signal,
                  cacheRetention: "short",
                  sessionId: ctx.sessionManager.getSessionId(),
                  ...(ctx.thinkingLevel && ctx.thinkingLevel !== "off" ? { reasoning: ctx.thinkingLevel } : {}),
                });

                for await (const event of stream) {
                  if (controller.signal.aborted || closed) break;

                  if (event.type === "text_delta") {
                    component.appendText(event.delta);
                  } else if (event.type === "done") {
                    const answer = extractAssistantText(event.message);
                    if (!answer.trim()) {
                      component.fail("The model returned an empty response.");
                      return;
                    }
                    component.finish(answer);
                    if (!closed) {
                      pi.appendEntry<BtwEntry>(ENTRY_TYPE, {
                        question,
                        answer,
                        provider: event.message.provider,
                        model: event.message.model,
                        timestamp: Date.now(),
                      });
                      pi.appendUsage({
                        kind: ENTRY_TYPE,
                        provider: event.message.provider,
                        model: event.message.model,
                        usage: event.message.usage,
                        note: oneLine(question).slice(0, 60),
                      });
                    }
                    return;
                  } else if (event.type === "error") {
                    if (event.reason === "aborted" || controller.signal.aborted || closed) {
                      component.cancel();
                    } else {
                      component.fail(event.error.errorMessage || "The model request failed.");
                    }
                    return;
                  }
                }

                if (controller.signal.aborted || closed) {
                  component.cancel();
                } else {
                  component.fail("The model stream ended without a response.");
                }
              } catch (error) {
                if (controller.signal.aborted || closed) {
                  component.cancel();
                } else {
                  component.fail(error instanceof Error ? error.message : String(error));
                }
              }
            })();

            return component;
          },
          {
            overlay: true,
            overlayOptions: {
              anchor: "center",
              width: "80%",
              minWidth: 44,
              maxHeight: "80%",
            },
          },
        );
      } finally {
        if (!controller.signal.aborted) controller.abort();
        ctx.signal?.removeEventListener("abort", onParentAbort);
        if (activeRun === controller) activeRun = undefined;
      }
    },
  });
}

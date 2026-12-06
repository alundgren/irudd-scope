import { expect } from "vite-plus/test";
import { rm } from "node:fs/promises";
import type { ElectronApplication, FrameLocator, Locator, Page } from "@playwright/test";
import { desktopFixture } from "./desktop-fixture.ts";
import {
  cardContent,
  cardHistory,
  newCanvas,
  openCard,
  pane,
  seedContent,
  type Content,
} from "./canvas-fixture.ts";
import type { AgentToolResult, FakeClaudeAgent } from "./canvas-chat-agent.ts";
import {
  assertChatViewInvariants,
  assertPrototypeFrameInvariants,
  assertToolbarInvariants,
  sendPrototypeCommand,
  type BridgeReply,
  type PrototypeViewport,
} from "./canvas-prototype-invariants.ts";

export type CardSnapshot = { content: Content; historyCount: number };

export type SeedOp = { op: "put" | "set"; id: string; value?: object; fields?: object };

export type InvariantOverrides = {
  expectedErrorCount?: number;
  activeScreen?: string;
  viewport?: PrototypeViewport;
};

export type ChatTurnOptions = {
  expectReply?: string | RegExp;
  expectToolError?: string | RegExp;
  expectCardChanged?: boolean;
  expectedHistoryDelta?: number;
  expectedErrorCount?: number;
  activeScreen?: string;
  waitForText?: string | RegExp;
};

function screenNames(content: Content): string[] {
  return Object.values(content)
    .filter(
      (record): record is Content[string] & { name: string; order: string } =>
        record.type === "screen" &&
        typeof record.name === "string" &&
        typeof record.order === "string",
    )
    .toSorted((left, right) => (left.order < right.order ? -1 : left.order > right.order ? 1 : 0))
    .map((record) => record.name);
}

function defaultScreenOf(content: Content, screens: readonly string[]): string | undefined {
  const meta = Object.values(content).find((record) => record.type === "meta");
  const preferred = typeof meta?.defaultScreen === "string" ? meta.defaultScreen : undefined;
  return preferred && screens.includes(preferred) ? preferred : screens[0];
}

function metaViewportOf(content: Content): PrototypeViewport | undefined {
  const meta = Object.values(content).find((record) => record.type === "meta");
  const value = meta?.viewport;
  return value === "fit" || value === "desktop" || value === "mobile" ? value : undefined;
}

/**
 * Stateful real-Electron test harness for UI prototype cards and card chat.
 * Tracks card/editor/chat state and enforces layout, security, toolbar, persistence,
 * and native WebContentsView invariants automatically after each transition.
 */
export class PrototypeHarness {
  readonly application: ElectronApplication;
  readonly page: Page;
  readonly tabId: string;
  readonly cardId: string;
  readonly cardTitle: string;
  readonly settingsDirectory: string;
  readonly agent?: FakeClaudeAgent;
  private readonly fixtureDirectory: string;

  private cardOpen = false;
  private chatEnabled = false;
  private coveringDialog = false;
  private viewport: PrototypeViewport = "fit";
  private activeScreen: string | undefined;
  private toolbarErrorsCleared = false;
  private chatWindow: Page | undefined;

  private constructor(init: {
    application: ElectronApplication;
    page: Page;
    tabId: string;
    cardId: string;
    cardTitle: string;
    settingsDirectory: string;
    fixtureDirectory: string;
    agent?: FakeClaudeAgent;
  }) {
    this.application = init.application;
    this.page = init.page;
    this.tabId = init.tabId;
    this.cardId = init.cardId;
    this.cardTitle = init.cardTitle;
    this.settingsDirectory = init.settingsDirectory;
    this.fixtureDirectory = init.fixtureDirectory;
    this.agent = init.agent;
  }

  static async launch(
    options: {
      agent?: FakeClaudeAgent;
      canvasName?: string;
      cardTitle?: string;
      captureExternalLinks?: boolean;
    } = {},
  ): Promise<PrototypeHarness> {
    const canvasName = options.canvasName ?? "Prototypes";
    const cardTitle = options.cardTitle ?? "UI prototype";
    const fixture = await desktopFixture({
      hideInitialPrompts: true,
      env: options.agent?.env,
    });
    const application = await fixture.launch();
    try {
      if (options.captureExternalLinks ?? true) {
        await application.evaluate(({ shell }) => {
          const urls: string[] = [];
          Object.assign(globalThis, { prototypeLinks: urls });
          shell.openExternal = async (url) => void urls.push(url);
        });
      }
      const page = await application.firstWindow();
      await page.getByRole("heading", { name: "Things your agents leave for you" }).waitFor();
      const tabId = await newCanvas(page, canvasName);
      const board = pane(page);
      await board.getByRole("button", { name: "Add card" }).click();
      await board.getByRole("menuitem", { name: "UI prototype" }).click();
      const card = board.getByRole("group", { name: cardTitle, exact: true });
      await card.getByText("Empty prototype").waitFor();
      const cardId = (await card.getAttribute("data-card-id"))!;
      return new PrototypeHarness({
        application,
        page,
        tabId,
        cardId,
        cardTitle,
        settingsDirectory: fixture.settingsDirectory,
        fixtureDirectory: fixture.directory,
        agent: options.agent,
      });
    } catch (error) {
      await application.close().catch(() => {});
      await rm(fixture.directory, { recursive: true, force: true });
      throw error;
    }
  }

  board(): Locator {
    return pane(this.page);
  }

  editor(): Locator {
    return pane(this.page);
  }

  tools(): Locator {
    return pane(this.page).getByRole("toolbar", { name: "Card" });
  }

  frameElement(): Locator {
    return pane(this.page).locator("iframe.prototype-frame");
  }

  prototypeFrame(): FrameLocator {
    return pane(this.page).frameLocator("iframe.prototype-frame");
  }

  chatPage(): Page {
    if (!this.chatWindow) throw new Error("Card chat has not been enabled yet.");
    return this.chatWindow;
  }

  externalLinks(): Promise<string[]> {
    return this.application.evaluate(
      () => (globalThis as unknown as { prototypeLinks: string[] }).prototypeLinks,
    );
  }

  content(): Promise<Content> {
    return cardContent(this.page, this.tabId, this.cardId);
  }

  historyCount(): number {
    return cardHistory(this.settingsDirectory, this.tabId, this.cardId);
  }

  async snapshotCard(): Promise<CardSnapshot> {
    return { content: await this.content(), historyCount: this.historyCount() };
  }

  async recordId(type: string, name: string): Promise<string | undefined> {
    const content = await this.content();
    return Object.entries(content).find(
      ([, record]) => record.type === type && record.name === name,
    )?.[0];
  }

  async assertCardUnchanged(before: CardSnapshot) {
    expect(await this.content()).toEqual(before.content);
    expect(this.historyCount()).toBe(before.historyCount);
  }

  assertCardHistoryAdvanced(before: CardSnapshot, expectedDelta?: number) {
    const current = this.historyCount();
    if (expectedDelta !== undefined) expect(current).toBe(before.historyCount + expectedDelta);
    else expect(current).toBeGreaterThan(before.historyCount);
  }

  command(type: string, input?: unknown): Promise<BridgeReply> {
    return sendPrototypeCommand(this.page, type, input);
  }

  async assertInvariants(overrides: InvariantOverrides = {}) {
    const expectChatVisible = this.cardOpen && this.chatEnabled && !this.coveringDialog;
    await assertChatViewInvariants(this.application, this.page, expectChatVisible);
    if (!this.cardOpen || this.coveringDialog) return;

    const content = await this.content();
    const screens = screenNames(content);
    const viewport = overrides.viewport ?? this.viewport;
    const screen =
      overrides.activeScreen ??
      (this.activeScreen && screens.includes(this.activeScreen)
        ? this.activeScreen
        : defaultScreenOf(content, screens));
    this.activeScreen = screen;

    await assertPrototypeFrameInvariants(this.page, {
      viewport,
      hasScreens: screens.length > 0,
      activeScreen: screen,
    });
    await assertToolbarInvariants(this.page, {
      viewport,
      screenCount: screens.length,
      activeScreen: screen,
      toolbarErrorsCleared: this.toolbarErrorsCleared,
      expectedErrorCount: overrides.expectedErrorCount,
    });
  }

  async openCard(overrides: InvariantOverrides = {}) {
    await openCard(this.page, this.cardTitle);
    this.cardOpen = true;
    this.activeScreen = undefined;
    this.toolbarErrorsCleared = false;
    const content = await this.content();
    this.viewport = metaViewportOf(content) ?? "fit";
    await this.assertInvariants(overrides);
  }

  async returnToBoard() {
    await this.tools().getByRole("button", { name: "Board" }).click();
    this.cardOpen = false;
    await assertChatViewInvariants(this.application, this.page, false);
    await expect.poll(() => this.board().locator("iframe").count()).toBe(0);
  }

  async seed(
    label: string,
    ops: readonly SeedOp[],
    options: InvariantOverrides & { waitForText?: string | RegExp } = {},
  ) {
    const refs = await seedContent(this.page, this.tabId, this.cardId, label, ops);
    this.toolbarErrorsCleared = false;
    const content = await this.content();
    const declaredViewport = metaViewportOf(content);
    if (declaredViewport && !options.viewport) this.viewport = declaredViewport;
    if (options.waitForText) await this.prototypeFrame().getByText(options.waitForText).waitFor();
    await this.assertInvariants(options);
    return refs;
  }

  async expectRefusedSeed(label: string, ops: readonly SeedOp[], errorMatch: string | RegExp) {
    const before = await this.snapshotCard();
    await expect(seedContent(this.page, this.tabId, this.cardId, label, ops)).rejects.toThrow(
      errorMatch,
    );
    await this.assertCardUnchanged(before);
    await this.assertInvariants();
  }

  async selectScreen(name: string, overrides: InvariantOverrides = {}) {
    await this.tools().getByLabel("Screen", { exact: true }).selectOption(name);
    this.activeScreen = name;
    await this.assertInvariants({ ...overrides, activeScreen: name });
  }

  async navigateInPrototype(
    action: () => Promise<void>,
    expectedScreen: string,
    overrides: InvariantOverrides = {},
  ) {
    await action();
    this.activeScreen = expectedScreen;
    await this.assertInvariants({ ...overrides, activeScreen: expectedScreen });
  }

  async selectViewport(viewport: PrototypeViewport, overrides: InvariantOverrides = {}) {
    await this.tools().getByLabel("Viewport", { exact: true }).selectOption(viewport);
    this.viewport = viewport;
    await this.assertInvariants({ ...overrides, viewport });
  }

  async reload(options: InvariantOverrides & { waitForText?: string | RegExp } = {}) {
    await this.tools().getByRole("button", { name: "Reload" }).click();
    this.toolbarErrorsCleared = false;
    if (options.waitForText) await this.prototypeFrame().getByText(options.waitForText).waitFor();
    await this.assertInvariants(options);
  }

  async openErrorLog(): Promise<Locator> {
    const button = this.tools().locator(".prototype-error-button");
    if ((await button.getAttribute("aria-expanded")) !== "true") await button.click();
    const log = this.tools().getByRole("log", { name: "Prototype errors" });
    await log.waitFor();
    return log;
  }

  async clearErrors() {
    await this.openErrorLog();
    await this.tools().getByRole("button", { name: "Clear prototype errors" }).click();
    this.toolbarErrorsCleared = true;
    await this.assertInvariants();
  }

  async openSettings() {
    await this.page.keyboard.press("ControlOrMeta+,");
    await this.page.getByLabel("Search settings").waitFor();
    this.coveringDialog = true;
    await assertChatViewInvariants(this.application, this.page, false);
  }

  async closeSettings(overrides: InvariantOverrides = {}) {
    await this.page.keyboard.press("Escape");
    await this.page.getByLabel("Search settings").waitFor({ state: "detached" });
    this.coveringDialog = false;
    await this.assertInvariants(overrides);
  }

  async enableCardChat(overrides: InvariantOverrides = {}): Promise<Page> {
    await this.openSettings();
    await this.page.getByLabel("Search settings").fill("card chat");
    const toggle = this.page.getByRole("switch", { name: "Card chat", exact: true });
    await toggle.focus();
    await this.page.keyboard.press("Space");
    await expect.poll(() => toggle.getAttribute("aria-checked")).toBe("true");
    // Dialog is still open, so the native chat view must remain hidden behind it.
    await assertChatViewInvariants(this.application, this.page, false);
    this.chatEnabled = true;
    await this.closeSettings(overrides);
    const find = () =>
      this.application.windows().find((window) => window.url() === "scope://app/chat.html");
    await expect.poll(() => find() !== undefined, { timeout: 15_000 }).toBe(true);
    this.chatWindow = find()!;
    await this.assertInvariants(overrides);
    return this.chatWindow;
  }

  async sendChatTurn(
    message: string,
    options: ChatTurnOptions = {},
  ): Promise<{ toolResults: AgentToolResult[]; before: CardSnapshot; after: CardSnapshot }> {
    const chat = this.chatPage();
    const before = await this.snapshotCard();
    const toolStart = this.agent ? await this.agent.toolResultCount() : 0;
    const priorTurns = await chat.locator(".chat-turn").count();

    const field = chat.getByLabel("Message", { exact: true });
    await expect.poll(() => field.isEnabled(), { timeout: 15_000 }).toBe(true);
    await field.fill(message);
    await field.press("Enter");

    await expect
      .poll(() => chat.locator(".chat-turn").count(), { timeout: 30_000 })
      .toBe(priorTurns + 1);
    if (options.expectReply) {
      await chat.locator(".chat-message-agent").filter({ hasText: options.expectReply }).waitFor();
    }
    if (options.expectToolError) {
      await chat
        .locator(".chat-tool-error")
        .filter({ hasText: options.expectToolError })
        .last()
        .waitFor();
    }
    if (options.expectCardChanged === false) await this.assertCardUnchanged(before);
    if (options.expectCardChanged === true) {
      this.toolbarErrorsCleared = false;
      this.assertCardHistoryAdvanced(before, options.expectedHistoryDelta);
    }
    if (options.waitForText) await this.prototypeFrame().getByText(options.waitForText).waitFor();

    await this.assertInvariants({
      expectedErrorCount: options.expectedErrorCount,
      activeScreen: options.activeScreen,
    });
    const after = await this.snapshotCard();
    const toolResults = this.agent ? await this.agent.toolResults({ since: toolStart }) : [];
    return { toolResults, before, after };
  }

  async undoLastTurn(
    options: InvariantOverrides & { expectedContent?: Content; waitForText?: string | RegExp } = {},
  ) {
    const chat = this.chatPage();
    const turns = chat.locator(".chat-turn");
    const count = await turns.count();
    let targetIndex = -1;
    for (let index = count - 1; index >= 0; index--) {
      if ((await turns.nth(index).getByRole("button", { name: "Undo turn" }).count()) > 0) {
        targetIndex = index;
        break;
      }
    }
    if (targetIndex < 0) throw new Error("No undoable turn found in card chat.");
    const turnCard = turns.nth(targetIndex);
    await turnCard.getByRole("button", { name: "Undo turn" }).click();
    await turnCard.getByText("Undone", { exact: true }).waitFor();
    this.toolbarErrorsCleared = false;
    if (options.expectedContent)
      await expect.poll(() => this.content(), { timeout: 15_000 }).toEqual(options.expectedContent);
    if (options.waitForText) await this.prototypeFrame().getByText(options.waitForText).waitFor();
    await this.assertInvariants(options);
  }

  async dispose() {
    await this.application.close();
    await rm(this.fixtureDirectory, { recursive: true, force: true });
  }
}

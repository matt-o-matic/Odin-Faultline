import type {
  PrivilegeNarration,
  PrivilegeNarrationEvent,
} from "./privilege-narration.js";

export class PrivilegeNarrationUi {
  private activeId?: string;

  constructor(
    private readonly root: HTMLElement,
    private readonly confirmation: {
      dialog: HTMLElement;
      content: HTMLElement;
      cancel: HTMLButtonElement;
      continue: HTMLButtonElement;
    },
    private readonly decide: (id: string, approved: boolean) => void,
  ) {
    confirmation.cancel.addEventListener("click", () => this.resolve(false));
    confirmation.continue.addEventListener("click", () => this.resolve(true));
  }

  render(event: PrivilegeNarrationEvent): void {
    this.activeId = event.id;
    if (!event.narration) {
      this.root.hidden = true;
      this.root.replaceChildren();
      this.confirmation.dialog.hidden = true;
      this.confirmation.content.replaceChildren();
      document.body.classList.remove("privilege-narration-active");
      return;
    }
    if (event.narration.presentation === "confirmation") {
      this.root.hidden = true;
      this.root.replaceChildren();
      this.confirmation.content.replaceChildren(content(event.narration));
      this.confirmation.dialog.hidden = false;
      this.confirmation.continue.focus();
    } else {
      this.confirmation.dialog.hidden = true;
      this.confirmation.content.replaceChildren();
      this.root.replaceChildren(content(event.narration));
      this.root.hidden = false;
    }
    document.body.classList.add("privilege-narration-active");
  }

  isCurrent(id: string): boolean {
    return this.activeId === id;
  }

  awaitingConfirmation(): boolean {
    return !this.confirmation.dialog.hidden;
  }

  private resolve(approved: boolean): void {
    const id = this.activeId;
    if (!id || this.confirmation.dialog.hidden) return;
    this.confirmation.dialog.hidden = true;
    this.confirmation.content.replaceChildren();
    this.decide(id, approved);
  }
}

function content(narration: PrivilegeNarration): HTMLElement {
  const section = document.createElement("section");
  section.className = "privilege-narration-content";

  const heading = document.createElement("strong");
  heading.textContent = narration.title;
  const reason = document.createElement("p");
  reason.textContent = narration.reason;
  const services = document.createElement("ul");
  for (const service of narration.affectedServices) {
    const item = document.createElement("li");
    item.textContent = service;
    services.append(item);
  }
  const preserved = document.createElement("p");
  preserved.textContent = narration.preserved;
  const waiting = document.createElement("p");
  waiting.className = "privilege-narration-waiting";
  waiting.textContent = narration.waiting;
  section.append(heading, reason, services, preserved, waiting);
  return section;
}

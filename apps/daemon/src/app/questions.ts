import { randomUUID } from "node:crypto";
import { type AnswerResult, type DeviceRecord, type DeviceStore, type OpenQuestion, type Projects, type SessionManager, type SettledQuestion, settledBy } from "@aaroncx/engine";
import {
  type Answer,
  type AnswerReceipt,
  type AppErrorCode,
  type Question,
  type QuestionList,
  QUEUE_MAX,
  type SessionId,
  sha256Hex,
} from "@aaroncx/protocol";
import { type MadeCard, questionCard } from "./card.ts";
import type { NonceBook } from "./nonces.ts";
import { no, type Outcome, ok } from "./writing.ts";

export interface AppQuestionsOptions {
  manager: SessionManager;
  projects: Projects;
  devices: DeviceStore;
  nonces: NonceBook;
}

/**
 * The questions that wait for a person, as a paired phone reads and answers them (decision record 0014, milestone
 * 4). They are the policy's, which lists them beside the clients it asks: a phone is never asked, so one that goes
 * away changes nothing. Reading them is what every paired phone may do; an answer is signed, for one question, as
 * its card showed it, once, where the phone may write, and never for good.
 */
export class AppQuestions {
  /** The card of every open question that was read, for as long as it is open: reading it again costs nothing. */
  private readonly cards = new WeakMap<OpenQuestion, MadeCard>();

  constructor(private readonly options: AppQuestionsOptions) {}

  /** The keys of the open questions, oldest first. */
  open(): string[] {
    return this.options.manager.questions().map(({ key }) => key);
  }

  /** The one card of an open question, made when it is first asked for: every device, list and stream gets the same. */
  private cardOf(question: OpenQuestion, folder: string): MadeCard {
    let made = this.cards.get(question);
    if (!made) {
      made = questionCard(question.params, folder);
      this.cards.set(question, made);
    }
    return made;
  }

  /** An open question as a device gets it, with a number of its own for it; undefined once it is settled. */
  forDevice(key: string, deviceId: string): Question | undefined {
    const { manager, nonces } = this.options;
    const question = manager.question(key);
    const record = question && manager.get(question.sessionId);
    if (!question || !record) {
      return undefined;
    }
    return {
      key,
      sessionId: question.sessionId,
      sessionTitle: record.title ?? null,
      seq: question.seq,
      askedAt: question.askedAt,
      card: this.cardOf(question, record.cwd).text,
      nonce: nonces.issue(deviceId, key),
    };
  }

  /** GET /app/v1/permissions. */
  list(deviceId: string): QuestionList {
    return { questions: this.open().flatMap((key) => this.forDevice(key, deviceId) ?? []) };
  }

  /** Whether an answer to this question can still say something: it waits, or was settled lately. */
  isKnown(sessionId: SessionId, key: string): boolean {
    const { manager } = this.options;
    return (manager.question(key) ?? manager.settledQuestion(key))?.sessionId === sessionId;
  }

  /**
   * POST /app/v1/sessions/:id/permissions/:key, once the dispatcher has verified the signature and its number. All
   * of it runs in one step: what is checked here is what is answered.
   */
  answer(device: DeviceRecord, sessionId: SessionId, key: string, answer: Answer): Outcome<AnswerReceipt> {
    const { manager, projects, devices } = this.options;
    const refuse = (why: AppErrorCode) => {
      devices.audit("answer_refused", { deviceId: device.id, detail: { sessionId, question: key, why } });
      return no<AnswerReceipt>(why);
    };
    const late = (settled: SettledQuestion) => {
      const mine = settled.by?.kind === "device" && settled.by.deviceId === device.id;
      devices.audit("answer_refused", { deviceId: device.id, detail: { sessionId, question: key, why: "settled" } });
      // A phone that lost the answer to its answer hears that it counted.
      return ok<AnswerReceipt>({ accepted: mine && settled.optionId === answer.choiceId, by: mine ? "this" : settledBy(settled) });
    };

    const settled = manager.settledQuestion(key);
    if (settled) {
      return late(settled);
    }
    const question = manager.question(key);
    const record = manager.get(sessionId);
    if (!question || !record || question.sessionId !== sessionId) {
      return refuse("question_gone");
    }
    if (!projects.writable(record).writable) {
      return refuse(record.status === "closed" ? "session_closed" : "not_writable");
    }
    // The card of the question that waits now: an old one, or one changed on its way, answers nothing.
    const { card, text } = this.cardOf(question, record.cwd);
    if (sha256Hex(text) !== answer.cardSha256) {
      return refuse("card_changed");
    }
    const [choice, ...others] = card.choices.filter(({ id }) => id === answer.choiceId);
    if (!choice || others.length > 0) {
      return refuse("choice_unknown");
    }
    if (choice.kind.endsWith("_always")) {
      return refuse("always_refused");
    }
    if (choice.kind !== "reject_once" && (choice.kind !== "allow_once" || card.cut === true || card.missing !== undefined)) {
      return refuse("needs_computer");
    }
    const note = answer.note ?? undefined;
    if (note !== undefined && choice.kind !== "reject_once") {
      return refuse("invalid_request");
    }
    if (note !== undefined && manager.queue(sessionId).prompts.length >= QUEUE_MAX) {
      return refuse("queue_full"); // Before the denial, so that the person can say it without words, or later.
    }

    // On record before it counts: an answer that no audit has is not given.
    devices.audit("question_answered", {
      deviceId: device.id,
      detail: { sessionId, question: key, requestSeq: question.seq, choice: choice.id, kind: choice.kind, cardSha256: answer.cardSha256 },
    });
    let result: AnswerResult;
    try {
      result = manager.answerQuestion(key, choice.id, { kind: "device", deviceId: device.id, name: device.name });
    } catch (error) {
      refuse("internal"); // Its log could not be written: nobody answered, and the agent hears an error.
      throw error;
    }
    if (result.state !== "accepted") {
      return result.state === "late" ? late(result.settled) : refuse(result.state === "unknown" ? "question_gone" : "choice_unknown");
    }
    if (note !== undefined) {
      // A message of this device with an id of its own, that nobody can have used before. It goes once, because the
      // question is settled once, and the same request again never gets here.
      const promptId = `note-${randomUUID()}`;
      const { state } = manager.submit(sessionId, { promptId, text: note, deviceId: device.id, signed: true, withDenial: true });
      devices.audit("prompt_sent", { deviceId: device.id, detail: { sessionId, promptId, state, question: key } });
    }
    return ok<AnswerReceipt>({ accepted: true, by: "this" });
  }
}

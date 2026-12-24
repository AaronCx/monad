import { randomUUID } from "node:crypto";
import {
  type AnswerResult,
  commandRefusal,
  type DeviceRecord,
  type DeviceStore,
  type MadeCard,
  type OpenQuestion,
  type Projects,
  questionCard,
  refusesCommand,
  type SessionManager,
  type SettledQuestion,
  settledBy,
} from "@aaroncx/engine";
import {
  ANSWER_MAX_BYTES,
  type Answer,
  type AnswerReceipt,
  type AppErrorCode,
  type Question,
  type QuestionList,
  QUEUE_MAX,
  type SessionId,
  sha256Hex,
} from "@aaroncx/protocol";
import { DeviceLimiter } from "./limiter.ts";
import type { NonceBook } from "./nonces.ts";
import { no, type Outcome, ok } from "./writing.ts";

/** Rows of one device within a minute about answers that were refused before they were read: those need no signature of the approval key that holds. */
const REFUSALS_IN_AUDIT_PER_MINUTE = 10;

/** As long as every number that NonceBook gives, for the size of a question that has none yet. */
const NONCE_LENGTH = 43;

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
  /** The words that went with a denial, by their SHA-256, for as long as the question is remembered. */
  private readonly words = new WeakMap<SettledQuestion, string>();
  private readonly refusals = new DeviceLimiter(REFUSALS_IN_AUDIT_PER_MINUTE);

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

  /** An open question as every device gets it, but for its number; undefined once it is settled. */
  private shown(key: string): Omit<Question, "nonce"> | undefined {
    const { manager } = this.options;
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
    };
  }

  /** An open question as a device gets it, with a number of its own for it; undefined once it is settled. */
  forDevice(key: string, deviceId: string): Question | undefined {
    const shown = this.shown(key);
    return shown && { ...shown, nonce: this.options.nonces.issue(deviceId, key) };
  }

  /**
   * GET /app/v1/permissions: as many as an answer can hold, from the oldest on, and only they get a number. It does
   * not say that there are more: the machine stream sends every open question when it opens, one by one.
   */
  list(deviceId: string): QuestionList {
    const questions: Question[] = [];
    let room = ANSWER_MAX_BYTES - Buffer.byteLength(JSON.stringify({ questions }));
    for (const key of this.open()) {
      const shown = this.shown(key);
      if (!shown) {
        continue;
      }
      // With the comma behind it.
      room -= Buffer.byteLength(JSON.stringify({ ...shown, nonce: "-".repeat(NONCE_LENGTH) })) + 1;
      if (room < 0) {
        break;
      }
      questions.push({ ...shown, nonce: this.options.nonces.issue(deviceId, key) });
    }
    return { questions };
  }

  /** Whether an answer to this question can still say something: it waits, or was settled lately. */
  isKnown(sessionId: SessionId, key: string): boolean {
    const { manager } = this.options;
    return (manager.question(key) ?? manager.settledQuestion(key))?.sessionId === sessionId;
  }

  /** An answer that never got as far as `answer`: its question, its number, its signature or its body would not do. */
  refused(device: DeviceRecord, sessionId: string, key: string, why: AppErrorCode): void {
    if (this.refusals.take(device.id)) {
      this.options.devices.audit("answer_refused", { deviceId: device.id, detail: { sessionId, question: key, why } });
    }
  }

  /**
   * POST /app/v1/sessions/:id/permissions/:key, once the dispatcher has verified the signature and its number. All
   * of it runs in one step: what is checked here is what is answered.
   */
  answer(device: DeviceRecord, sessionId: SessionId, key: string, answer: Answer): Outcome<AnswerReceipt> {
    const { manager, projects, devices } = this.options;
    const note = answer.note ?? undefined;
    const refuse = (why: AppErrorCode, sentence?: string) => {
      devices.audit("answer_refused", { deviceId: device.id, detail: { sessionId, question: key, why } });
      return no<AnswerReceipt>(why, sentence === undefined ? undefined : new Error(sentence));
    };
    const late = (settled: SettledQuestion) => {
      const mine = settled.by?.kind === "device" && settled.by.deviceId === device.id;
      devices.audit("answer_refused", { deviceId: device.id, detail: { sessionId, question: key, why: "settled" } });
      // A phone that lost the answer to its answer hears that it counted, if all of this one did, its words too.
      const counted = mine && settled.optionId === answer.choiceId && (note === undefined || this.words.get(settled) === sha256Hex(note));
      return ok<AnswerReceipt>({ accepted: counted, by: mine ? "this" : settledBy(settled) });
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
    const { card, text, isCurrent } = this.cardOf(question, record.cwd);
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
    // The session's folder, or one on the way to a file, can have become a link while the question waited, and a yes is
    // for where the card says that a file is. First of all, because the card of now can be whole where this one is not.
    if (choice.kind !== "reject_once" && !isCurrent()) {
      this.cards.delete(question);
      return refuse("card_changed");
    }
    if (choice.kind !== "reject_once" && (choice.kind !== "allow_once" || card.cut === true || card.missing !== undefined)) {
      return refuse("needs_computer");
    }
    if (note !== undefined && choice.kind !== "reject_once") {
      return refuse("invalid_request");
    }
    // Before the denial, so that the person can say it without words, or later.
    if (note !== undefined && manager.isClosing(sessionId)) {
      return refuse("session_closed");
    }
    if (note !== undefined && manager.queue(sessionId).prompts.length >= QUEUE_MAX) {
      return refuse("queue_full");
    }
    if (note !== undefined && refusesCommand(record.backend, [{ type: "text", text: note }])) {
      return refuse("command_refused", commandRefusal(record.backend));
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
      let state: string;
      try {
        ({ state } = manager.submit(sessionId, { promptId, text: note, deviceId: device.id, signed: true, withDenial: true }));
      } catch (error) {
        refuse("internal"); // The denial stands and its words went nowhere, which the phone must not take for all of it.
        throw error;
      }
      const denied = manager.settledQuestion(key);
      if (denied) {
        this.words.set(denied, sha256Hex(note));
      }
      devices.audit("prompt_sent", { deviceId: device.id, detail: { sessionId, promptId, state, question: key } });
    }
    return ok<AnswerReceipt>({ accepted: true, by: "this" });
  }
}

import { isDeepStrictEqual } from "node:util";
import { type DeviceRecord, type DeviceStore, NextListChangedError } from "@aaroncx/engine";
import { NEXT_CHANGES_PER_MINUTE, type NextList as PhonesList, type PutPhonesNextRequest } from "@aaroncx/protocol";
import type { NextList } from "../next.ts";
import { DeviceLimiter } from "./limiter.ts";
import { no, type Outcome, ok } from "./writing.ts";

/** For an id that is not on the list: somebody can have changed it at the computer or on another phone since this one showed it. */
const NOT_ON_IT = "The list on the computer is not the one that was shown. Look at it again. Only the computer puts an AI on it: monad next set";
/** For a change of a list that is another one by now, where the phone said which one it had shown. */
const MEANWHILE = "The list was changed since this phone showed it, so it was left as it is. Look at it again before you change it.";
const TOO_OFTEN = "This device changed the list too often. Wait a minute and try again.";

export interface AppNextOptions {
  list: Pick<NextList, "forPhone" | "keep">;
  devices: DeviceStore;
  /** Waits, half a second at most, until the list has what the servers have now that are asked for their models. */
  catchUp: () => Promise<void>;
}

/**
 * The list of the AIs that go on where another one is at its limit, as a paired phone reads and changes it. It is the computer's
 * one list, the same for every phone. To each on it a person agreed at the computer, who read there what it gets and what that
 * costs, and a phone can only sort these, take one off and switch the list off. So a change is not signed, as the choice of
 * another model is not either.
 */
export class AppNext {
  private readonly changes = new DeviceLimiter(NEXT_CHANGES_PER_MINUTE);

  constructor(private readonly options: AppNextOptions) {}

  /** GET /app/v1/next. A server that was started a moment ago counts in it, as in the machine's answer. */
  async read(): Promise<PhonesList> {
    await this.options.catchUp();
    return this.now();
  }

  /**
   * PUT /app/v1/next: these stay, in this order. Nothing is waited for before the change, so that it undoes none that came later.
   * The same list again changes nothing and costs nothing. With `was` nothing changes where the list is not that one any more, also where
   * it is the wanted one already: what the phone shows is not so, and it has to look again.
   */
  change(device: DeviceRecord, { entries: ids, was }: PutPhonesNextRequest): Outcome<PhonesList> {
    const { list, devices } = this.options;
    const before = this.now();
    const isNow = (those: string[]) => isDeepStrictEqual(before.entries.map(({ id }) => id), those);
    if (isNow(ids) && (was === undefined || isNow(was))) {
      return ok(before);
    }
    if (!this.changes.has(device.id)) {
      return no("too_many_changes", new Error(TOO_OFTEN));
    }
    try {
      if (!list.keep(ids, was)) {
        return no("invalid_request", new Error(NOT_ON_IT));
      }
    } catch (error) {
      if (error instanceof NextListChangedError) {
        return no("invalid_request", new Error(MEANWHILE));
      }
      throw error;
    }
    this.changes.take(device.id);
    devices.audit("next_changed", { deviceId: device.id, detail: { entries: ids.join(", ") } });
    return ok(this.now());
  }

  private now(): PhonesList {
    return { entries: this.options.list.forPhone() };
  }
}

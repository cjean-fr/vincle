import { setTimeout as delay } from "node:timers/promises";

import { failure } from "../errors.js";

const RETRIES = 3;

/** Send a request, retrying when the service is unreachable, busy or throttling. */
export async function request(
  send: () => Promise<Response>,
  pause: (milliseconds: number) => Promise<unknown> = delay,
): Promise<Response> {
  for (let attempt = 0; ; attempt++) {
    let response: Response | undefined;
    try {
      response = await send();
    } catch (error) {
      if (attempt === RETRIES) throw error;
    }
    if (response && response.status !== 429 && response.status < 500) return response;
    if (response && attempt === RETRIES) return response;
    await response?.body?.cancel();
    await pause(250 * 4 ** attempt);
  }
}

/** Read a required secret, naming the variable but never its value. */
export function credential(name: string, target: string): string {
  const value = process.env[name];
  if (!value)
    throw failure(`${name} is not set.`, {
      reason: "DEPLOY_FAILED",
      hint: `Set ${name} in the environment of ssg deploy. Do not write it in ssg.config.ts.`,
      context: { target },
    });
  return value;
}

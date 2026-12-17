import type { JSX } from "@vincle/core";

import { flowContext } from "../context.js";
import { Defer } from "./Defer.js";

export interface SuspenseProps {
  /**
   * Accepted for kitajs source compatibility. Flow isolates each render by
   * context, so no request id has to be threaded through the tree.
   */
  rid?: number | string;
  fallback: JSX.Element;
  children: JSX.Element;
  catch?: JSX.Element | ((error: unknown) => JSX.Element);
}

/**
 * The kitajs-shaped boundary: `fallback` in the shell, async `children`
 * patched in when ready, `catch` for their errors. It is a transparent alias
 * of `<Defer>` with generated target and replace merge; use `<Defer>` for
 * targets, merge positions, timeouts and streaming children.
 *
 * Without `catch`, a child error rejects the stream, as in kitajs, instead of
 * keeping the fallback like a bare `<Defer>`.
 */
export function Suspense(props: SuspenseProps): JSX.Element | null {
  // Name this component in the outside-a-flow-render error, not the alias target.
  flowContext("<Suspense>");
  const { fallback, children, catch: catchProp } = props;
  return (
    <Defer
      fallback={fallback}
      onError={
        catchProp === undefined
          ? (error) => {
              throw error;
            }
          : typeof catchProp === "function"
            ? (error) => catchProp(error)
            : () => catchProp
      }
    >
      {children}
    </Defer>
  );
}

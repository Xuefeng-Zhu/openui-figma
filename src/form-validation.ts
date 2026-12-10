import { ACTION_STEPS, validate, type ActionPlan, type ParsedRule } from "@openuidev/lang-core";

export interface FormValidation {
  edited: Set<string>;
  submitted: Set<string | undefined>;
}

export function isSubmission(variant: unknown, action?: ActionPlan): boolean {
  return (variant === undefined || variant === null || variant === "primary") &&
    (!action?.steps || action.steps.some((step) =>
      step.type === ACTION_STEPS.ToAssistant || step.type === "custom_action" ||
      (step.type === ACTION_STEPS.Run && step.refType === "mutation")));
}

function hasUrlHost(value: string): boolean {
  if (typeof URL === "function") {
    try {
      return !!new URL(value).host;
    } catch {
      return false;
    }
  }
  // The Figma main sandbox may omit URL. Read the authority directly for the spec's host check.
  const authority = /^[a-z][a-z\d+.-]*:\/\/([^/?#]+)/i.exec(value.trim())?.[1];
  if (!authority) return false;
  const host = authority.slice(authority.lastIndexOf("@") + 1);
  return /^(?:\[[\da-f:.]+\]|[^:\s[\]\\]+)(?::\d+)?$/i.test(host);
}

export function fieldError(value: unknown, rules: ParsedRule[]) {
  return validate(value, rules, {
    url(value) {
      if (value == null || value === "" || (typeof value === "object" && !Object.keys(value).length)) return;
      return typeof value === "string" && hasUrlHost(value) ? undefined : "Please enter a valid URL";
    },
  });
}

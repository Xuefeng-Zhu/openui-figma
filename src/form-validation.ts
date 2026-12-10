import { ACTION_STEPS, builtInValidators, validate, type ActionPlan, type ParsedRule } from "@openuidev/lang-core";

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

export function fieldError(value: unknown, rules: ParsedRule[]) {
  return validate(value, rules, {
    url(value) {
      const error = builtInValidators.url(value);
      if (error) return error;
      if (typeof value === "string" && value && !new URL(value).host) return "Please enter a valid URL";
    },
  });
}

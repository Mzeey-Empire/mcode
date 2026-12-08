import { expect, it } from "vitest";
import { z } from "zod";
import { SettingsSchema } from "../models/settings";

function unwrap(schema: z.ZodTypeAny): z.ZodTypeAny {
  if (schema instanceof z.ZodDefault) return unwrap(schema.removeDefault());
  if (schema instanceof z.ZodOptional || schema instanceof z.ZodNullable) return unwrap(schema.unwrap());
  if (schema instanceof z.ZodEffects) return unwrap(schema.innerType());
  return schema;
}

it("groups settings into categories with camelCase keys and at most three levels", () => {
  function walk(schema: z.ZodTypeAny, path: string[]) {
    const value = unwrap(schema);
    if (!(value instanceof z.ZodObject)) return;
    for (const [key, child] of Object.entries<z.ZodTypeAny>(value.shape)) {
      const next = [...path, key];
      expect(key, `${next.join(".")}: use camelCase setting keys`).toMatch(/^[a-z][a-zA-Z0-9]*$/);
      expect(next.length, `${next.join(".")}: flatten to category.qualifier.setting`).toBeLessThanOrEqual(3);
      if (path.length === 0) expect(unwrap(child), `${key}: put settings inside a category object`).toBeInstanceOf(z.ZodObject);
      walk(child, next);
    }
  }
  walk(SettingsSchema(), []);
});

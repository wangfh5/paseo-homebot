import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

/** Host-wide preferences: every Paseo app connected to this host shares them. */
export const homebotPrefs = defineSettings({
  id: "preferences",
  scope: "host",
  version: 1,
  schema: z.object({ confirmNewMain: z.boolean().default(true) }),
});

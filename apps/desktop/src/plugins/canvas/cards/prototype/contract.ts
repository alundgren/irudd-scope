import { MAX_CARD_BYTES, MAX_CARD_RECORDS } from "../../../../canvas-records/contract.ts";
import {
  checkPrototypeContent,
  PROTOTYPE_CARD_TYPE,
  validatePrototypeRecord,
} from "../../../../prototype/contract.ts";
import type { CardTypeContract } from "../types.ts";

export * from "../../../../prototype/contract.ts";

export const prototypeCard: CardTypeContract = {
  type: PROTOTYPE_CARD_TYPE,
  version: 1,
  label: "UI prototype",
  validate: validatePrototypeRecord,
  check: checkPrototypeContent,
  empty: () => ({}),
  limits: { records: MAX_CARD_RECORDS, textChars: MAX_CARD_BYTES },
};

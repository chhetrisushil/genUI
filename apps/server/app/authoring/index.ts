// apps/server/app/authoring/index.ts — the authoring surface (the A1 proof machinery lives, frozen,
// under store/migrations/legacy/ since 6.3 E1).
export { authoringCatalogFor } from "./catalog";
export { UNTITLED_OBJECTIVE, familyRootTitle, synthesizeIntent } from "./intent";
export { isValidOrderKey } from "./orderKeys";

# server

A Loom app scaffolded with `create-loom-app`, following the folder convention:

```
app/
  flows/<name>/flow.ts   your flows (add with: loom new flow <name>)
  tools/<name>.ts        tools     (loom new tool <name>)
  agents/<name>.ts       agents    (loom new agent <name>)
  skills/<name>.ts       skills    (loom new skill <name>)
  schedules/<name>.ts    schedules (loom new schedule <name>)
  memories/<name>.ts     memories  (loom new memory <name>)
  projections/<name>.ts  projections (loom new projection <name>)
  middleware.ts          cross-cutting effect middleware
  config.ts              the app (defineConfig)
  loom.gen.ts            generated flow registration (pnpm gen)
```

```sh
pnpm install
pnpm start   # run the flow once
pnpm test    # run the eval
pnpm gen     # regenerate app/loom.gen.ts after adding flows
```

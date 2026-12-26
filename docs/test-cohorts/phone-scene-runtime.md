# The phone scene generator's runtime

`tests/phone-scene-runtime.test.ts` is in the integration cohort, since it starts the installed Electron as Node.
Its one case runs `scripts/generate-phone-scene.ts --check` there and reads the refusal.
It has the 5 s default budget: its fastest run on a Mac took 0.3 s.

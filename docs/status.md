# The test rounds

Each round ran the skill unattended on synthetic inputs, and a model judged every run. The four prompts are a new analysis, a seeded one, a conversion and an update.

A combination is one prompt at one capability, high or medium. It passes when both its runs pass and agree closely. A run that misses a must criterion fails.

| Version | Model | Rounds | Outcome |
|---|---|---|---|
| 0.1.0 acceptance | glm-5.3 and glm-5.3-flash | 16 runs: 4 prompts at 2 capabilities | 3 of 8 combinations passed; the v1 acceptance gate failed |
| 0.6.0 | Claude Opus 5.5, high | 6 runs: 3 prompts, 2 runs each | 2 of 3 prompts passed; the new analysis failed a must criterion; postmortems did not run |
| 0.7.0 flow model | DeepSeek V4.1-Flash, high and medium | 12 runs: 3 prompts, 2 capabilities, 2 runs | 0 of 6 combinations passed; 4 of 12 runs passed individually |
| Prose, six rounds | DeepSeek V4.1-Flash | 96 runs: 6 rounds of 16 | 1, 1, 4, 2, 3 and 4 of 8 combinations passed |
| 0.8.0 and 0.12.0 | glm-5.3-flash, high | 8 runs each in opencode | 2 of 4 combinations passed in each |
| 0.12.0 and 0.13.0 | glm-5.4, high | 8 runs each in opencode | 4 of 4 combinations passed in each |
| 0.13.1 acceptance | Claude Opus 5.5 and Sonnet 5.5, high | 16 runs: 4 prompts at 2 capabilities | 8 of 8 combinations passed; the v1 acceptance gate passed |

The opencode rounds ran the medium capability only; `high` after a Claude or glm model is its reasoning effort. Each round ran every prompt twice, so it can show only a large difference.

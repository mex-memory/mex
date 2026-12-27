---
{
  "mex": {
    "id": "mx_deepbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    "kind": "rule",
    "scope": [
      "**"
    ],
    "source": {
      "type": "review",
      "ref": "https://github.com/acme/app/pull/4",
      "producer": "learn-deeper",
      "quote": "Target the development branch."
    },
    "evidence": "review",
    "one_line": "Target the development branch.",
    "checks": [],
    "practice": {
      "verdict": "followed",
      "form": "base-branch",
      "check": {
        "form": "base-branch",
        "base": {
          "anyOf": [
            "development"
          ]
        }
      },
      "n": 10,
      "follows": 10,
      "newest": 10,
      "prs": [
        10,
        9,
        8,
        7,
        6,
        5,
        4,
        3,
        2,
        1
      ],
      "until": "2026-05-01T00:00:00.000Z"
    },
    "status": "active",
    "created": "2026-11-23"
  }
}
---
Target the development branch. The newest merges use it.

// GENERATED from v5/lang/kernel.ts and v5/lang/prelude.booey by scripts/gen-sdk.mjs.
// Do not edit: run `npm run gen`. `npm run gen:check` fails when this is stale.

export const SIGS = {
  "pointer": {
    "params": [
      {
        "name": "el",
        "type": "ref"
      },
      {
        "name": "action",
        "type": [
          "click",
          "down",
          "move",
          "up"
        ]
      }
    ],
    "flags": {
      "button": [
        "left",
        "right",
        "middle"
      ],
      "count": "num"
    },
    "result": "void"
  },
  "key": {
    "params": [
      {
        "name": "chord",
        "type": "string"
      }
    ],
    "flags": {},
    "result": "void"
  },
  "keys": {
    "params": [
      {
        "name": "text",
        "type": "string"
      }
    ],
    "flags": {},
    "result": "void"
  },
  "text": {
    "params": [
      {
        "name": "text",
        "type": "string"
      }
    ],
    "flags": {},
    "result": "void"
  },
  "snap": {
    "params": [],
    "flags": {
      "chars": "num",
      "all": "bool",
      "interactive": "bool",
      "ax": "bool",
      "fp": "bool"
    },
    "result": "string"
  },
  "find": {
    "params": [
      {
        "name": "text",
        "type": "string"
      }
    ],
    "flags": {
      "role": "string",
      "chars": "num"
    },
    "result": "refs"
  },
  "cdp": {
    "params": [
      {
        "name": "method",
        "type": "string"
      },
      {
        "name": "params",
        "type": "json",
        "optional": true
      }
    ],
    "flags": {
      "frame": "string"
    },
    "result": "json"
  },
  "click": {
    "params": [
      {
        "name": "el",
        "type": "ref"
      }
    ],
    "flags": {},
    "result": "void"
  },
  "dblclick": {
    "params": [
      {
        "name": "el",
        "type": "ref"
      }
    ],
    "flags": {},
    "result": "void"
  },
  "rightclick": {
    "params": [
      {
        "name": "el",
        "type": "ref"
      }
    ],
    "flags": {},
    "result": "void"
  },
  "hover": {
    "params": [
      {
        "name": "el",
        "type": "ref"
      }
    ],
    "flags": {},
    "result": "void"
  },
  "fill": {
    "params": [
      {
        "name": "el",
        "type": "ref"
      },
      {
        "name": "text",
        "type": "string"
      }
    ],
    "flags": {},
    "result": "void"
  },
  "type": {
    "params": [
      {
        "name": "el",
        "type": "ref"
      },
      {
        "name": "text",
        "type": "string"
      }
    ],
    "flags": {},
    "result": "void"
  },
  "press": {
    "params": [
      {
        "name": "chord",
        "type": "string"
      }
    ],
    "flags": {},
    "result": "void"
  },
  "select": {
    "params": [
      {
        "name": "el",
        "type": "ref"
      },
      {
        "name": "option",
        "type": "string"
      }
    ],
    "flags": {},
    "result": "void"
  },
  "check": {
    "params": [
      {
        "name": "el",
        "type": "ref"
      }
    ],
    "flags": {},
    "result": "void"
  },
  "uncheck": {
    "params": [
      {
        "name": "el",
        "type": "ref"
      }
    ],
    "flags": {},
    "result": "void"
  },
  "gettext": {
    "params": [
      {
        "name": "el",
        "type": "ref"
      }
    ],
    "flags": {},
    "result": "string"
  },
  "getvalue": {
    "params": [
      {
        "name": "el",
        "type": "ref"
      }
    ],
    "flags": {},
    "result": "string"
  },
  "gethtml": {
    "params": [
      {
        "name": "el",
        "type": "ref"
      }
    ],
    "flags": {},
    "result": "string"
  },
  "getattr": {
    "params": [
      {
        "name": "el",
        "type": "ref"
      },
      {
        "name": "name",
        "type": "string"
      }
    ],
    "flags": {},
    "result": "string"
  },
  "eval": {
    "params": [
      {
        "name": "js",
        "type": "rest"
      }
    ],
    "flags": {},
    "result": "json"
  },
  "scrollto": {
    "params": [
      {
        "name": "el",
        "type": "ref"
      }
    ],
    "flags": {},
    "result": "json"
  },
  "scroll": {
    "params": [
      {
        "name": "dir",
        "type": "string"
      }
    ],
    "flags": {},
    "result": "json"
  },
  "goto": {
    "params": [
      {
        "name": "url",
        "type": "string"
      }
    ],
    "flags": {},
    "result": "void"
  },
  "reload": {
    "params": [],
    "flags": {},
    "result": "void"
  },
  "back": {
    "params": [],
    "flags": {},
    "result": "void"
  },
  "forward": {
    "params": [],
    "flags": {},
    "result": "void"
  },
  "accept": {
    "params": [],
    "flags": {},
    "result": "json"
  },
  "dismiss": {
    "params": [],
    "flags": {},
    "result": "json"
  },
  "answer": {
    "params": [
      {
        "name": "text",
        "type": "string"
      }
    ],
    "flags": {},
    "result": "json"
  }
} as const;

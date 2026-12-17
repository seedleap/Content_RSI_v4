// Generated from system/telemetry/experiment-fields.json · SHA256 b41d18d1a0a2b446077c985809652c0cb9d27d33b23a25678b3a7a0b2c03532c. Do not edit.
export const trialSchema = {
  "names": {
    "stages": {
      "assignment": "exp_assignment",
      "opportunity": "exp_opportunity",
      "delivery": "exp_delivery",
      "render": "exp_render",
      "exposure": "exp_exposure"
    },
    "responses": [
      "exp_response",
      "action_result",
      "continuation_state"
    ],
    "cancel": "exp_opportunity_skip",
    "id": "exp_id"
  },
  "responses": [
    "experiment_response",
    "action_result",
    "continuation_state"
  ],
  "native": {
    "event": "gameplay_experiment",
    "elements": {
      "assignment": "assignment",
      "opportunity": "opportunity",
      "delivery": "delivery",
      "render": "render",
      "exposure": "exp_exposure"
    },
    "wire": {
      "experiment_id": "exp_id",
      "allocation_epoch": "split_epoch",
      "account_switched": "identity_changed",
      "allocation_bp": "split_bp"
    }
  },
  "version": 1,
  "stages": {
    "assignment": "experiment_assignment",
    "opportunity": "experiment_opportunity",
    "delivery": "experiment_delivery",
    "render": "experiment_render",
    "exposure": "exp_exposure"
  },
  "effects": {
    "A": {
      "control_unchanged": true,
      "treatment_applied": false
    },
    "B": {
      "control_unchanged": false,
      "treatment_applied": true
    }
  },
  "cancellation": {
    "event": "experiment_opportunity_skip",
    "element": "revoke",
    "fields": [
      "field_schema_version",
      "experiment_id",
      "creative_rev",
      "allocation_epoch",
      "unit",
      "shared_room",
      "play_inst",
      "exp_seq",
      "dedup_key",
      "event_at",
      "account_switched",
      "outcome"
    ],
    "reasons": {
      "account_switched": true,
      "v3_room_changed": false,
      "v3_identity_lost": null,
      "v3_identity_unknown": null,
      "v3_override": null
    },
    "roomOnly": [
      "v3_room_changed"
    ]
  },
  "fields": {
    "field_schema_version": {
      "type": "int",
      "source": "game"
    },
    "experiment_id": {
      "type": "string",
      "source": "game",
      "aliases": [
        "exp_id"
      ]
    },
    "creative_rev": {
      "type": "string",
      "source": "game"
    },
    "allocation_epoch": {
      "type": "string",
      "source": "game"
    },
    "unit": {
      "type": "string",
      "source": "game",
      "enum": [
        "user",
        "room"
      ]
    },
    "shared_room": {
      "type": "bool",
      "source": "game"
    },
    "pre_seat": {
      "type": "bool",
      "source": "game",
      "optional": true
    },
    "rid": {
      "type": "digest",
      "source": "game",
      "when": "room"
    },
    "play_inst": {
      "type": "string",
      "source": "game"
    },
    "opportunity_id": {
      "type": "string",
      "source": "game",
      "phases": [
        "opportunity",
        "delivery",
        "render",
        "exposure"
      ]
    },
    "dedup_key": {
      "type": "string",
      "source": "game"
    },
    "assigned_arm": {
      "type": "arm",
      "source": "game",
      "aliases": [
        "arm"
      ]
    },
    "delivered_arm": {
      "type": "arm",
      "source": "game",
      "phases": [
        "delivery",
        "render",
        "exposure"
      ]
    },
    "rendered_arm": {
      "type": "arm",
      "source": "game",
      "phases": [
        "render",
        "exposure"
      ]
    },
    "event_at": {
      "type": "ms",
      "source": "game"
    },
    "render_at": {
      "type": "ms",
      "source": "game",
      "phases": [
        "render",
        "exposure"
      ]
    },
    "exp_seq": {
      "type": "int",
      "source": "game",
      "optional": false
    },
    "seq": {
      "type": "int",
      "source": "sdk",
      "optional": true
    },
    "td_track_t": {
      "type": "ms",
      "source": "sdk"
    },
    "event_time_ms": {
      "type": "ms",
      "source": "platform"
    },
    "identity_source": {
      "type": "string",
      "source": "game",
      "enum": [
        "platform",
        "anonymous",
        "anon",
        "guest",
        "forced",
        "unknown"
      ]
    },
    "identity_status": {
      "type": "string",
      "source": "game",
      "enum": [
        "known",
        "anonymous",
        "anon",
        "guest",
        "forced",
        "unknown"
      ]
    },
    "internal_override": {
      "type": "bool",
      "source": "game"
    },
    "forced_override": {
      "type": "bool",
      "source": "game"
    },
    "late_identity": {
      "type": "bool",
      "source": "game"
    },
    "account_switched": {
      "type": "bool",
      "source": "game"
    },
    "wrong_render": {
      "type": "bool",
      "source": "game"
    },
    "fallback": {
      "type": "bool",
      "source": "game"
    },
    "eligible": {
      "type": "bool",
      "source": "game",
      "phases": [
        "opportunity",
        "delivery",
        "render",
        "exposure"
      ]
    },
    "foreground": {
      "type": "bool",
      "source": "game"
    },
    "vis": {
      "type": "string",
      "source": "sdk",
      "enum": [
        "visible",
        "hidden",
        "prerender",
        "background",
        "unknown"
      ],
      "optional": true
    },
    "control_unchanged": {
      "type": "bool",
      "source": "game",
      "phases": [
        "render",
        "exposure"
      ]
    },
    "treatment_applied": {
      "type": "bool",
      "source": "game",
      "phases": [
        "render",
        "exposure"
      ]
    },
    "effective": {
      "type": "bool",
      "source": "game",
      "optional": true,
      "phases": [
        "render",
        "exposure"
      ]
    },
    "allocation_bp": {
      "type": "int",
      "source": "game"
    }
  }
} as const

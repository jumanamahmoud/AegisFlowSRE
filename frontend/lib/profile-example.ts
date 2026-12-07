// The profile format shown on the System profile page. The rules live in
// backend/engine/system_profile.py; backend/tests/test_system_profile.py
// checks that both examples here are accepted.

export const PROFILE_YAML = `version: 1
system:
  name: My Shop
  description: Online shop. Customers pay by card.
  business_hours: "08:00-22:00 Europe/London"
  worst_outcomes:
    - Customers can't pay
services:
  - id: checkout-service
    name: Checkout Service
    tier: critical
    purpose: Builds the basket and starts the payment.
    depends_on:
      - { target: payment-service, protocol: gRPC }
    known_failure_modes:
      - payment timeouts shown as checkout errors
  - id: payment-service
    name: Payment Service
    tier: critical
    purpose: Authorises card payments.
    depends_on:
      - { target: payment-db, kind: external, type: database, protocol: TCP }
    known_failure_modes:
      - payment-db connection pool exhausted
escalation_hints:
  - Any failure to take payments needs people straight away
sample_alerts:
  - service_id: payment-service
    alert: "payment-db: connection pool exhausted, all payments failing"
    expected_category: database
    expected_severity: 3
`;

export const PROFILE_JSON = `{
  "version": 1,
  "system": {
    "name": "My Shop",
    "description": "Online shop. Customers pay by card.",
    "business_hours": "08:00-22:00 Europe/London",
    "worst_outcomes": ["Customers can't pay"]
  },
  "services": [
    {
      "id": "checkout-service",
      "name": "Checkout Service",
      "tier": "critical",
      "purpose": "Builds the basket and starts the payment.",
      "depends_on": [{ "target": "payment-service", "protocol": "gRPC" }],
      "known_failure_modes": ["payment timeouts shown as checkout errors"]
    },
    {
      "id": "payment-service",
      "name": "Payment Service",
      "tier": "critical",
      "purpose": "Authorises card payments.",
      "depends_on": [
        { "target": "payment-db", "kind": "external", "type": "database", "protocol": "TCP" }
      ],
      "known_failure_modes": ["payment-db connection pool exhausted"]
    }
  ],
  "escalation_hints": ["Any failure to take payments needs people straight away"],
  "sample_alerts": [
    {
      "service_id": "payment-service",
      "alert": "payment-db: connection pool exhausted, all payments failing",
      "expected_category": "database",
      "expected_severity": 3
    }
  ]
}
`;

export const NOTES_EXAMPLE = `# Notes from the platform team

## How we judge impact
- Failed payments are always critical.
- Late confirmation emails are not urgent.

## Past incidents
- Card payments timed out because payment-db ran out of connections.
`;

export interface FormatField {
  name: string;
  required: boolean;
  description: string;
}

export const PROFILE_FIELDS: FormatField[] = [
  { name: "version", required: true, description: "Always the number 1, without quotes." },
  { name: "system.name", required: true, description: "The system's name, up to 200 characters." },
  { name: "system.description", required: false, description: "What it does, up to 500 characters." },
  { name: "system.business_hours", required: false, description: "Plain text, up to 100 characters." },
  { name: "system.worst_outcomes", required: false, description: "List of up to 10 texts." },
  { name: "services", required: true, description: "List of 1 to 200 services, each with its own id." },
  {
    name: "services[].id",
    required: true,
    description: "Lower-case letters, digits, dots, dashes or underscores. Use the same id as in your alerts.",
  },
  { name: "services[].name", required: false, description: "Display name." },
  { name: "services[].tier", required: false, description: "critical, standard or low. Nothing else." },
  { name: "services[].purpose", required: false, description: "One sentence, up to 500 characters." },
  {
    name: "services[].depends_on",
    required: false,
    description:
      "List of objects, not plain names. target is required; kind is service (default) or external; protocol and type are optional.",
  },
  {
    name: "services[].known_failure_modes",
    required: false,
    description: "List of up to 20 texts, 200 characters each.",
  },
  { name: "escalation_hints", required: false, description: "List of up to 20 texts." },
  {
    name: "sample_alerts",
    required: false,
    description:
      "Up to 100 labelled alerts for calibration. Each needs service_id, alert, expected_category (infrastructure, application, database, dependency, security or unknown) and expected_severity (0 Low to 3 Critical).",
  },
];

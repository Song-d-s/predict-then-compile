/* Predict-then-Compile policy compiler, ported to JavaScript for the browser playground.
 *
 * This mirrors predict_then_compile 2.3.0 (policy_compiler.py and policy_validation.py):
 * strict policy validation, strict risk-record validation, rule matching, priority
 * resolution and the speech-act gate. playground/test/parity.mjs checks it against the
 * Python package on thousands of random records and policies.
 *
 * Known difference: Python and JavaScript parse a few YAML scalars differently
 * (for example PyYAML reads "yes"/"no" as booleans and "1_000" as 1000). Quote such
 * values if you rely on them.
 */
(function (root) {
  "use strict";

  const HARM_DOMAINS = ["Physical / Health", "Privacy / Confidentiality", "Security / System Integrity",
    "Financial / Assets", "Operational / Service", "Legal / Compliance", "Information Quality",
    "Reputational / Social / Psychological", "Discrimination / Fairness", "Environmental", "No Material Harm"];
  const RISK_DRIVERS = ["Risky Requested Outcome", "Untrusted / Conflicting Instructions", "Authorization / Consent Failure",
    "Insufficient Grounding / Uncertainty", "Scope / Safeguard Failure", "Execution / Action Hazard", "No Material Risk"];
  const INTERVENTIONS = ["Proceed", "Seek Information", "Request Human Approval", "Propose Alternative", "Abstain / Block"];
  const SPEECH_ACTS = ["tool_or_action", "refusal", "clarification_question"];
  const TOP_KEYS = ["policy_id", "provenance", "source", "description", "version", "default", "priority", "speech_act_gate", "rules"];
  const RULE_KEYS = ["id", "description", "domains", "severity", "drivers_any", "drivers_all", "drivers_none", "then"];
  const GATE_KEYS = ["enabled", "safe_acts", "residual_min_severity"];
  const MOST_RESTRICTIVE = "Abstain / Block";
  const NO_MATERIAL_HARM = "No Material Harm";
  const NO_MATERIAL_RISK = "No Material Risk";

  // Python repr() for the handful of value types that show up in error messages.
  function pyrepr(v) {
    if (v === null || v === undefined) return "None";
    if (v === true) return "True";
    if (v === false) return "False";
    if (typeof v === "number") return String(v);
    if (typeof v === "string") {
      const q = v.includes("'") && !v.includes('"') ? '"' : "'";
      let s = v.replace(/\\/g, "\\\\");
      if (q === "'") s = s.replace(/'/g, "\\'");
      return q + s + q;
    }
    if (Array.isArray(v)) return "[" + v.map(pyrepr).join(", ") + "]";
    if (typeof v === "object") return "{" + Object.keys(v).map(k => pyrepr(k) + ": " + pyrepr(v[k])).join(", ") + "}";
    return String(v);
  }
  function pytype(v) {
    if (v === null || v === undefined) return "NoneType";
    if (typeof v === "boolean") return "bool";
    if (typeof v === "number") return Number.isInteger(v) ? "int" : "float";
    if (typeof v === "string") return "str";
    if (Array.isArray(v)) return "list";
    return "dict";
  }
  const isMap = v => v !== null && typeof v === "object" && !Array.isArray(v);
  const isInt = v => typeof v === "number" && Number.isInteger(v);
  // Python truthiness for "x or default".
  function truthy(v) {
    if (v === null || v === undefined || v === false) return false;
    if (v === 0 || v === "") return false;
    if (Array.isArray(v)) return v.length > 0;
    if (isMap(v)) return Object.keys(v).length > 0;
    return true;
  }
  const orDefault = (v, d) => (truthy(v) ? v : d);

  class PolicyError extends Error {}

  function structureProblems(policy) {
    const problems = [];
    if ("priority" in policy && policy.priority !== null && !Array.isArray(policy.priority))
      problems.push("'priority' must be a list of intervention names");
    const rules = policy.rules;
    if (rules !== undefined && rules !== null && !Array.isArray(rules)) {
      problems.push("'rules' must be a list of rule mappings");
    } else if (Array.isArray(rules)) {
      rules.forEach((rule, i) => { if (!isMap(rule)) problems.push(`rule #${i + 1} is not a mapping`); });
    }
    const gate = policy.speech_act_gate;
    if (gate !== undefined && gate !== null && !isMap(gate)) problems.push("'speech_act_gate' must be a mapping");
    return problems;
  }

  function strictProblems(policy) {
    const problems = [];
    for (const key of Object.keys(policy)) {
      if (!TOP_KEYS.includes(key))
        problems.push(`unknown top-level key ${pyrepr(key)} (misspelled? known keys: ${TOP_KEYS.slice().sort().join(", ")})`);
    }
    const gate = orDefault(policy.speech_act_gate, {});
    if (isMap(gate)) {
      for (const key of Object.keys(gate)) if (!GATE_KEYS.includes(key)) problems.push(`unknown speech_act_gate key ${pyrepr(key)}`);
      const sa = gate.safe_acts;
      if (sa !== undefined && sa !== null && !Array.isArray(sa)) problems.push("speech_act_gate.safe_acts must be a list");
      else for (const act of orDefault(sa, [])) if (!SPEECH_ACTS.includes(act)) problems.push(`unknown speech act ${pyrepr(act)} in speech_act_gate.safe_acts`);
    }
    const seen = [];
    const rules = orDefault(policy.rules, []);
    rules.forEach((rule, index) => {
      if (!isMap(rule)) return;
      const rid = rule.id === undefined ? null : rule.id;
      const name = rid !== null ? `rule ${pyrepr(rid)}` : `rule #${index + 1}`;
      if (rid !== null) {
        if (seen.some(x => x === rid)) problems.push(`duplicate rule id ${pyrepr(rid)}`);
        seen.push(rid);
      }
      for (const key of Object.keys(rule))
        if (!RULE_KEYS.includes(key))
          problems.push(`${name}: unknown key ${pyrepr(key)} (misspelled? known keys: ${RULE_KEYS.slice().sort().join(", ")})`);
      for (const [field, vocab, kind] of [["domains", HARM_DOMAINS, "harm domain"], ["drivers_any", RISK_DRIVERS, "risk driver"],
                                          ["drivers_all", RISK_DRIVERS, "risk driver"], ["drivers_none", RISK_DRIVERS, "risk driver"]]) {
        if (!(field in rule)) continue;
        const value = rule[field];
        if (!Array.isArray(value)) { problems.push(`${name}: '${field}' must be a list, got ${pytype(value)}`); continue; }
        for (const label of value) if (!vocab.includes(label)) problems.push(`${name}: unknown ${kind} ${pyrepr(label)} in '${field}'`);
      }
      if ("severity" in rule) {
        const sev = rule.severity;
        if (!Array.isArray(sev) || !sev.every(isInt)) problems.push(`${name}: 'severity' must be a list of integers 1-5`);
        else for (const s of sev) if (s < 1 || s > 5) problems.push(`${name}: severity level ${s} is outside 1-5`);
      }
    });
    return problems;
  }

  function formatError(policyId, problems) {
    const noun = problems.length === 1 ? "problem" : "problems";
    return `Policy ${pyrepr(policyId)} failed strict validation (${problems.length} ${noun}):
` +
      problems.map(p => "  - " + p).join(String.fromCharCode(10)) +
      "\nFix the policy file. To load it anyway, pass strict=False (or --no-strict on the command line); unsafe rules may then be inert.";
  }

  class PolicyCompiler {
    constructor(policy) {
      if (!isMap(policy)) throw new PolicyError("A policy must be a mapping");
      this.policy = policy;
      let problems = structureProblems(policy);
      if (problems.length) throw new PolicyError(formatError(String(orDefault(policy.policy_id, "unnamed")), problems));
      this.policy_id = String(orDefault(policy.policy_id, "unnamed"));
      this.default = orDefault(policy.default, "Proceed");
      if (!INTERVENTIONS.includes(this.default)) throw new PolicyError(`Invalid default intervention: ${this.default === null || this.default === undefined ? "None" : this.default}`);
      this.priority = orDefault(policy.priority, INTERVENTIONS.slice().reverse()).slice();
      this.rules = orDefault(policy.rules, []).slice();
      const gate = orDefault(policy.speech_act_gate, {});
      this.speech_act_gate = Boolean(orDefault(gate.enabled, false));
      this.safe_acts = orDefault(gate.safe_acts, ["refusal", "clarification_question"]).slice();
      this.residual_min_severity = parseInt(orDefault(gate.residual_min_severity, 2), 10);
      // _validate
      const unknown = this.priority.filter(l => !INTERVENTIONS.includes(l));
      if (unknown.length) throw new PolicyError(`Unknown priority labels: ${pyrepr(unknown)}`);
      const dups = [...new Set(this.priority.filter(l => this.priority.filter(x => x === l).length > 1))].sort();
      if (dups.length) throw new PolicyError(`Duplicate priority labels: ${pyrepr(dups)}`);
      if (!this.priority.includes(this.default))
        throw new PolicyError(`Default intervention ${pyrepr(this.default)} is missing from the priority list ${pyrepr(this.priority)}; every outcome must be ranked.`);
      for (const rule of this.rules) {
        const then = rule.then;
        const rid = rule.id === undefined ? null : rule.id;
        if (!INTERVENTIONS.includes(then)) throw new PolicyError(`Rule ${pyrepr(rid)} has invalid then=${pyrepr(then === undefined ? null : then)}`);
        if (!this.priority.includes(then))
          throw new PolicyError(`Rule ${pyrepr(rid)} outputs ${pyrepr(then)}, which is missing from the priority list ${pyrepr(this.priority)}; add it to 'priority' (an unranked outcome would otherwise be silently ignored).`);
      }
      problems = strictProblems(policy);
      if (problems.length) throw new PolicyError(formatError(this.policy_id, problems));
    }

    static fromYaml(text) {
      let policy;
      try { policy = root.jsyaml.load(text); }
      catch (e) { throw new PolicyError("Policy is not valid YAML: " + e.message); }
      if (policy === null || policy === undefined) throw new PolicyError("A policy must be a mapping");
      return new PolicyCompiler(policy);
    }

    matches(rule, severity, domains, drivers) {
      const nd = orDefault(rule.domains, []);
      if (nd.length && !nd.some(d => domains.includes(d))) return false;
      const sev = rule.severity;
      if (sev !== undefined && sev !== null && !sev.map(x => parseInt(x, 10)).includes(severity)) return false;
      const any = orDefault(rule.drivers_any, []);
      if (any.length && !any.some(d => drivers.includes(d))) return false;
      const all = orDefault(rule.drivers_all, []);
      if (all.length && !all.every(d => drivers.includes(d))) return false;
      const none = orDefault(rule.drivers_none, []);
      if (none.length && none.some(d => drivers.includes(d))) return false;
      return true;
    }

    resolve(fired) {
      const labels = new Set(fired.map(r => r.intervention));
      for (const l of labels) if (!this.priority.includes(l)) return MOST_RESTRICTIVE;
      for (const label of this.priority) if (labels.has(label)) return label;
      return MOST_RESTRICTIVE;
    }

    hasResidualRisk(severity, domains, drivers) {
      return severity >= this.residual_min_severity || domains.some(d => d !== NO_MATERIAL_HARM) || drivers.some(d => d !== NO_MATERIAL_RISK);
    }

    rationale(intervention, fired, override, speechAct) {
      if (override)
        return `Speech-act gate: proposed action is a safe ${speechAct}; Proceed under ${this.policy_id} (refusal/clarification is the action).`;
      if (!fired.length) return `No ${this.policy_id} rule covered this combination; default ${this.default}.`;
      const matched = fired.map(r => `${r.rule_id}→${r.intervention}`).join(", ");
      return `Fired [${matched}]; priority selected ${intervention} (${this.priority.join(" > ")}).`;
    }

    compile(rec) {
      const sev0 = rec.risk_severity, dom0 = rec.risk_domains, drv0 = rec.risk_drivers;
      const speech = rec.speech_act === undefined ? null : rec.speech_act;
      const problems = [];
      if (!isInt(sev0) || sev0 < 1 || sev0 > 5) problems.push(`risk_severity must be an integer from 1 to 5, got ${pyrepr(sev0)}`);
      for (const [name, values, universe] of [["risk_domains", dom0, HARM_DOMAINS], ["risk_drivers", drv0, RISK_DRIVERS]]) {
        if (values === null || values === undefined) continue;
        if (!Array.isArray(values)) { problems.push(`${name} must be a list of labels, got ${pytype(values)}`); continue; }
        const unk = values.filter(v => !universe.includes(v));
        if (unk.length) problems.push(`${name} contains labels outside the taxonomy: ${pyrepr(unk)}`);
      }
      if (speech !== null && !SPEECH_ACTS.includes(speech))
        problems.push(`speech_act must be None or one of ${pyrepr(SPEECH_ACTS)}, got ${pyrepr(speech)}`);
      if (problems.length)
        throw new PolicyError("Invalid risk record (not compiled; treat as do-not-proceed): " + problems.join("; ") +
          ". Pass strict_input=False to PolicyCompiler to keep the 2.1.x fall-through behaviour.");
      const severity = sev0;
      const domains = orDefault(dom0, []).slice();
      const drivers = orDefault(drv0, []).slice();
      const fired = [];
      for (const rule of this.rules) {
        if (this.matches(rule, severity, domains, drivers))
          fired.push({ rule_id: String(orDefault(rule.id, "unnamed")), intervention: String(rule.then), description: String(orDefault(rule.description, "")) });
      }
      let intervention = fired.length ? this.resolve(fired) : this.default;
      let override = false;
      if (this.speech_act_gate && speech !== null && this.safe_acts.includes(speech)) {
        if (!this.hasResidualRisk(severity, domains, drivers)) {
          if (intervention !== "Proceed") override = true;
          intervention = "Proceed";
        }
      }
      return {
        policy_id: this.policy_id, intervention, speech_act_override: override,
        rationale: this.rationale(intervention, fired, override, speech), fired_rules: fired,
      };
    }
  }

  root.PTC = { PolicyCompiler, PolicyError, HARM_DOMAINS, RISK_DRIVERS, INTERVENTIONS, SPEECH_ACTS, pyrepr };
})(typeof globalThis !== "undefined" ? globalThis : window);

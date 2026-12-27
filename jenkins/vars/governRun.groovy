// governRun: Govern for Jenkins. Runs the pinned, checksum-verified `govern`
// binary on this agent, so a command runs only on a Decionis ALLOW whose
// single-use grant this step claimed (enforce), or runs at once with the
// verdict recorded beside it (shadow). `command: 'terraform'` runs
// `govern terraform`, which binds the grant to the saved plan (Govern 2.3.0
// or later).
//
// It returns the verdict's outputs as a map and sets them as GOVERN_* in
// env. See governRun.txt and jenkins/README.md for every setting.
//
// Load it as a trusted Global Pipeline Library: it reads its pinned release
// with JsonSlurperClassic.

import groovy.json.JsonOutput
import groovy.json.JsonSlurperClassic

/** Settings governRun accepts; anything else is a typo and fails the step. */
@NonCPS
static List<String> governSettingNames() {
  return [
    'command', 'mode', 'action', 'environment', 'resource', 'payload', 'run', 'args', 'shell',
    'failOn', 'escalation', 'approver', 'approverRole', 'policyFile', 'ai', 'timeout', 'intentTtl',
    'apiUrl', 'apiKeyCredentialsId', 'workspaceIdCredentialsId', 'workspaceId', 'propagate',
    'releaseBaseUrl', 'report',
  ]
}

/** The outputs govern writes to GOVERN_OUTPUT_FILE, and the map keys governRun returns them as. */
@NonCPS
static Map<String, String> governOutputNames() {
  return [
    GOVERN_DECISION: 'decision', GOVERN_DECISION_ID: 'decisionId', GOVERN_DOSSIER_ID: 'dossierId',
    GOVERN_DOSSIER_URL: 'dossierUrl', GOVERN_VERIFY_URL: 'verifyUrl', GOVERN_INTENT_ID: 'intentId',
    GOVERN_INTENT_HASH: 'intentHash', GOVERN_REASON_CODES: 'reasonCodes', GOVERN_POLICY_VERSION: 'policyVersion',
    GOVERN_POLICY_SHA256: 'policySha256', GOVERN_POLICY_PATH: 'policyPath', GOVERN_MODE: 'mode',
    GOVERN_FAIL_CLOSED: 'failClosed', GOVERN_EXECUTED: 'executed', GOVERN_CLAIMED: 'claimed',
    GOVERN_EXIT_CODE: 'exitCode', GOVERN_OUTCOME: 'outcome', GOVERN_FINALIZATION: 'finalization',
    GOVERN_BADGE_MARKDOWN: 'badgeMarkdown',
  ]
}

def call(Map settings = [:]) {
  Map config = governSettings(settings)
  Map pin = governPin(libraryResource('com/decionis/govern/release.json'), config.releaseBaseUrl as String)
  boolean unix = isUnix()
  String home = "${pwd(tmp: true)}/govern"
  String outputs = "${home}/outputs-${UUID.randomUUID().toString()}.env"

  List<String> installEnv = [
    "GOVERN_PIN_VERSION=${pin.version}", "GOVERN_PIN_TAG=${pin.tag}", "GOVERN_PIN_BASE=${pin.base}",
    "GOVERN_HOME=${home}",
  ] + governSumVariables(pin.sha256 as Map)
  String executable = ''
  withEnv(installEnv) {
    String printed = unix ?
      sh(script: libraryResource('com/decionis/govern/install.sh'), returnStdout: true, label: "Install govern ${pin.version}") :
      powershell(script: libraryResource('com/decionis/govern/install.ps1'), returnStdout: true, label: "Install govern ${pin.version}")
    executable = governLastLine(printed)
  }
  if (!executable) {
    error('governRun: the govern install printed no executable path')
  }

  List credentials = [string(credentialsId: config.apiKeyCredentialsId, variable: 'DECIONIS_API_KEY')]
  if (!config.workspaceId) {
    credentials << string(credentialsId: config.workspaceIdCredentialsId, variable: 'DECIONIS_TENANT_ID')
  }
  List<String> runEnv = governEnvironment(config, executable, outputs)
  String script = unix ? governShellLine(config) : governPowerShellLine(config)

  int status = 0
  withCredentials(credentials) {
    withEnv(runEnv) {
      status = unix ?
        sh(script: script, returnStatus: true, label: "govern ${config.command}") :
        powershell(script: script, returnStatus: true, label: "govern ${config.command}")
    }
  }

  Map result = [status: status, governVersion: pin.version]
  if (fileExists(outputs)) {
    result.putAll(governParseOutputs(readFile(outputs)))
    withEnv(["GOVERN_OUTPUT_FILE=${outputs}"]) {
      if (unix) {
        sh(script: 'rm -f "$GOVERN_OUTPUT_FILE"', label: 'Remove govern outputs')
      } else {
        powershell(script: 'Remove-Item -Force -LiteralPath $env:GOVERN_OUTPUT_FILE', label: 'Remove govern outputs')
      }
    }
  }
  Map<String, String> names = governOutputNames()
  for (String variable : names.keySet()) {
    String key = names[variable]
    env.setProperty(variable, result.containsKey(key) ? (result[key] as String) : '')
  }
  env.GOVERN_STATUS = status as String

  if (status != 0 && config.propagate) {
    String decision = result.decision ? " (${result.decision})" : ''
    error("governRun: govern ${config.command} exited ${status}${decision}; the gated command did not run or did not succeed")
  }
  return result
}

/** Validates and defaults the settings, failing on any it doesn't know. */
@NonCPS
static Map governSettings(Map given) {
  List<String> unknown = given.keySet().collect { it as String }.findAll { !governSettingNames().contains(it) }
  if (unknown) {
    throw new IllegalArgumentException("governRun: unknown setting(s) ${unknown.join(', ')}")
  }
  Map config = [
    command: 'run', mode: 'enforce', action: 'workflow.step', environment: '', resource: '', payload: '',
    run: '', args: [], shell: '', failOn: 'block', escalation: 'none', approver: '', approverRole: '',
    policyFile: null, ai: 'on', timeout: '20s', intentTtl: '5m', apiUrl: 'https://api.decionis.com',
    apiKeyCredentialsId: 'decionis-api-key', workspaceIdCredentialsId: 'decionis-workspace-id',
    workspaceId: '', propagate: true, releaseBaseUrl: '', report: '',
  ] + given
  governOneOf('command', config.command, ['run', 'terraform'])
  governOneOf('mode', config.mode, ['enforce', 'shadow'])
  governOneOf('failOn', config.failOn, ['block', 'escalate', 'block_or_escalate', 'never'])
  governOneOf('escalation', config.escalation, ['none', 'managed'])
  governOneOf('ai', config.ai, ['on', 'off'])
  if (config.shell) {
    governOneOf('shell', config.shell, ['bash', 'sh', 'pwsh', 'powershell', 'cmd'])
  }
  if (!((config.apiUrl as String) ==~ /^https:\/\/\S+$/)) {
    throw new IllegalArgumentException('governRun: apiUrl must be an https URL')
  }
  if (!(config.args instanceof List)) {
    throw new IllegalArgumentException('governRun: args must be a list of strings')
  }
  config.args = (config.args as List).collect { it as String }
  if (config.payload instanceof Map) {
    config.payload = JsonOutput.toJson(config.payload)
  }
  String payload = ((config.payload ?: '') as String).trim()
  if (payload) {
    Object parsed = null
    try {
      parsed = new JsonSlurperClassic().parseText(payload)
    } catch (Exception ignored) {
      parsed = null
    }
    if (!(parsed instanceof Map)) {
      throw new IllegalArgumentException('governRun: payload must be a JSON object')
    }
  }
  config.payload = payload
  config.propagate = config.propagate as boolean
  return config
}

@NonCPS
static void governOneOf(String name, Object value, List<String> allowed) {
  if (!allowed.contains(value as String)) {
    throw new IllegalArgumentException("governRun: ${name} must be one of ${allowed.join(', ')}, not ${value}")
  }
}

/** The repository's one Govern pin (govern.release.json), as the library carries it. */
@NonCPS
static Map governPin(String text, String mirror) {
  Map raw = new JsonSlurperClassic().parseText(text) as Map
  String version = raw.version as String
  String tag = raw.tag as String
  String base = ((mirror ?: raw.base) as String).replaceAll(/\/+$/, '')
  if (!(version ==~ /^[0-9]+\.[0-9]+\.[0-9]+$/)) {
    throw new IllegalArgumentException("governRun: the pinned release has no version: ${version}")
  }
  if (!(tag ==~ /^v[0-9][0-9A-Za-z.\-]*$/)) {
    throw new IllegalArgumentException("governRun: the pinned release has no tag: ${tag}")
  }
  if (!base.startsWith('https://')) {
    throw new IllegalArgumentException('governRun: the release download base must be https')
  }
  Map sums = [:]
  ((raw.sha256 ?: [:]) as Map).each { k, v ->
    if ((v as String) ==~ /^[0-9a-f]{64}$/) {
      sums[k as String] = v as String
    }
  }
  return [version: version, tag: tag, base: base, sha256: sums]
  }
  
  @NonCPS
  static List<String> governSumVariables(Map sums) {
    return sums.collect { target, sum -> "GOVERN_SUM_${(target as String).toUpperCase().replace('-', '_')}=${sum}" as String }
  }
  
  /**
   * The variables govern reads. The key and the workspace id come from
   * withCredentials; an empty value clears one the agent had set.
   */
  @NonCPS
  static List<String> governEnvironment(Map config, String executable, String outputs) {
    Map vars = [
      GOVERN_BIN: executable,
      DECIONIS_API_URL: (config.apiUrl as String).replaceAll(/\/+$/, ''),
      GOVERN_MODE: config.mode,
      GOVERN_ACTION: config.action,
      GOVERN_RESOURCE: config.resource,
      GOVERN_PAYLOAD: config.payload,
      GOVERN_ENVIRONMENT: config.environment,
      GOVERN_RUN: config.command == 'run' ? config.run : '',
      GOVERN_SHELL: config.shell,
      GOVERN_FAIL_ON: config.failOn,
      GOVERN_ESCALATION: config.escalation,
      GOVERN_APPROVER: config.escalation == 'managed' ? config.approver : '',
      GOVERN_APPROVER_ROLE: config.escalation == 'managed' ? config.approverRole : '',
      GOVERN_POLICY_FILE: config.policyFile ?: '',
      GOVERN_AI: config.ai,
      GOVERN_TIMEOUT: config.timeout,
      GOVERN_INTENT_TTL: config.intentTtl,
      GOVERN_REPORT: config.report,
      GOVERN_OUTPUT_FILE: outputs,
  ]
  if (config.workspaceId) {
    vars.DECIONIS_TENANT_ID = config.workspaceId
  }
  return vars.collect { k, v -> "${k}=${(v ?: '') as String}" as String }
}

/** The govern command line for sh, every argument single-quoted. */
@NonCPS
static String governShellLine(Map config) {
  List<String> words = ['"$GOVERN_BIN"', config.command as String]
  if (governPolicyCleared(config)) {
    words << '--policy-file='
  }
  words.addAll((config.args as List).collect { governShellQuote(it as String) })
  return '#!/bin/sh\n' + words.join(' ') + '\n'
}

/** The govern command line for PowerShell, every argument single-quoted. */
@NonCPS
static String governPowerShellLine(Map config) {
  List<String> words = ['& $env:GOVERN_BIN', config.command as String]
  if (governPolicyCleared(config)) {
    words << "'--policy-file='"
  }
  words.addAll((config.args as List).collect { governPowerShellQuote(it as String) })
  return words.join(' ') + '\nexit $LASTEXITCODE\n'
}

/** policyFile: '' sends no policy file; an empty variable would mean govern's default. */
@NonCPS
static boolean governPolicyCleared(Map config) {
  return config.command == 'run' && config.policyFile != null && (config.policyFile as String).trim() == ''
}

@NonCPS
static String governShellQuote(String value) {
  return "'" + value.replace("'", "'\\''") + "'"
}

@NonCPS
static String governPowerShellQuote(String value) {
  return "'" + value.replace("'", "''") + "'"
}

@NonCPS
static String governLastLine(String printed) {
  List<String> lines = (printed ?: '').readLines().collect { it.trim() }.findAll { it }
  return lines ? lines.last() : ''
}

/** GOVERN_<NAME>=value lines, as govern writes them on Jenkins. */
@NonCPS
static Map governParseOutputs(String text) {
  Map result = [:]
  Map<String, String> names = governOutputNames()
  for (String line : (text ?: '').readLines()) {
    int at = line.indexOf('=')
    if (at > 0) {
      String key = names[line.substring(0, at).trim()]
      if (key) {
        result[key] = line.substring(at + 1)
      }
    }
  }
  return result
}

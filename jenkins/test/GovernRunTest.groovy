// A light test of vars/governRun.groovy without a Jenkins controller: the
// step is compiled as Jenkins compiles it (with @NonCPS available) and run
// against stand-ins for the pipeline steps it calls. On a Linux or macOS
// machine `sh` really runs, so the install script downloads the pinned
// release, verifies it and runs the real govern binary; set
// GOVERN_TEST_OFFLINE=1 to skip those cases.
//
//   jenkins/test/run.sh
//
// It's no substitute for a run on a real Jenkins (see jenkins/README.md,
// "Testing"), which is the only place withCredentials, the CPS transform and
// the Windows powershell step run for real.

import org.codehaus.groovy.control.CompilerConfiguration
import org.codehaus.groovy.control.customizers.ImportCustomizer

File lib = new File(args ? args[0] : 'jenkins').canonicalFile
boolean offline = System.getenv('GOVERN_TEST_OFFLINE') == '1'
boolean unixHost = !System.getProperty('os.name').toLowerCase().contains('windows')

// --- the step, compiled with Jenkins' NonCPS annotation available ---------
GroovyClassLoader loader = new GroovyClassLoader(this.class.classLoader)
loader.parseClass('''
package com.cloudbees.groovy.cps
import java.lang.annotation.*
@Retention(RetentionPolicy.RUNTIME) @Target(ElementType.METHOD) @interface NonCPS {}
''')
CompilerConfiguration compiler = new CompilerConfiguration()
compiler.addCompilationCustomizers(new ImportCustomizer().addImports('com.cloudbees.groovy.cps.NonCPS'))

class StepFailed extends RuntimeException {
  StepFailed(String message) { super(message) }
}

/** Stand-ins for the pipeline steps governRun calls. */
class FakePipeline {
  File lib
  File tmp
  boolean unix = true
  boolean realShell = true
  Map<String, String> credentials = [:]
  Map<String, String> baseEnv = [:]
  List<Map<String, String>> overlays = []
  List<Map> calls = []
  Expando env = new Expando()
  Closure<String> resource = null

  Map<String, String> currentEnv() {
    Map<String, String> merged = new LinkedHashMap<String, String>(baseEnv)
    overlays.each { merged.putAll(it) }
    return merged
  }

  void bind(Binding binding) {
    binding.setVariable('env', env)
    binding.setVariable('libraryResource', { String path -> resource ? resource(path) : new File(lib, "resources/${path}").text })
    binding.setVariable('isUnix', { -> unix })
    binding.setVariable('pwd', { Map m -> tmp.path })
    binding.setVariable('string', { Map m -> m })
    binding.setVariable('error', { String message -> throw new StepFailed(message) })
    binding.setVariable('fileExists', { String path -> new File(path).exists() })
    binding.setVariable('readFile', { String path -> new File(path).text })
    binding.setVariable('withEnv', { List<String> list, Closure body ->
      Map<String, String> overlay = [:]
      list.each { String item -> int at = item.indexOf('='); overlay[item.substring(0, at)] = item.substring(at + 1) }
      overlays << overlay
      try { body() } finally { overlays.remove(overlays.size() - 1) }
    })
    binding.setVariable('withCredentials', { List bindings, Closure body ->
      Map<String, String> overlay = [:]
      bindings.each { Map b ->
        if (!credentials.containsKey(b.credentialsId)) throw new StepFailed("Could not find credentials entry with ID '${b.credentialsId}'")
        overlay[b.variable as String] = credentials[b.credentialsId]
      }
      overlays << overlay
      try { body() } finally { overlays.remove(overlays.size() - 1) }
    })
    binding.setVariable('sh', { Map m -> step('sh', m) })
    binding.setVariable('powershell', { Map m -> step('powershell', m) })
  }

  Object step(String kind, Map m) {
    calls << [kind: kind, script: m.script, env: currentEnv(), label: m.label]
    if (kind == 'powershell' || !realShell) {
      if (m.returnStdout) return 'C:\\agent\\govern\\govern.exe\n'
      if (m.returnStatus) return 0
      return null
    }
    File script = File.createTempFile('step', '.sh', tmp)
    script.text = m.script
    ProcessBuilder builder = new ProcessBuilder('/bin/sh', script.path)
    builder.environment().clear()
    builder.environment().putAll(currentEnv())
    builder.redirectError(ProcessBuilder.Redirect.INHERIT)
    if (!m.returnStdout) builder.redirectOutput(ProcessBuilder.Redirect.INHERIT)
    Process process = builder.start()
    String out = m.returnStdout ? process.inputStream.text : ''
    int code = process.waitFor()
    if (m.returnStatus) return code
    if (code != 0) throw new StepFailed("script returned exit code ${code}")
    return m.returnStdout ? out : null
  }
}

int passed = 0
List<String> failures = []
def check = { String name, Closure body ->
  try {
    body()
    passed++
    println "ok - ${name}"
  } catch (Throwable t) {
    failures << name
    println "not ok - ${name}: ${t.class.simpleName}: ${t.message}"
  }
}
def expectFailure = { Closure body, String pattern ->
  try {
    body()
  } catch (Throwable t) {
    assert t.message =~ pattern : "expected /${pattern}/, got: ${t.message}"
    return t
  }
  assert false : "expected a failure matching /${pattern}/"
}

Script newStep(FakePipeline fake, GroovyClassLoader loader, CompilerConfiguration compiler) {
  Binding binding = new Binding()
  fake.bind(binding)
  GroovyShell shell = new GroovyShell(loader, binding, compiler)
  return shell.parse(new File(fake.lib, 'vars/governRun.groovy'))
}

File tmpRoot = File.createTempDir('governRun', '')
FakePipeline fresh = new FakePipeline(lib: lib, tmp: tmpRoot)
Script step = newStep(fresh, loader, compiler)
Class S = step.getClass()

// --- settings, quoting and parsing ------------------------------------------
check('defaults are enforce, run, workflow.step and the hosted API') {
  Map c = S.governSettings([:])
  assert c.mode == 'enforce' && c.command == 'run' && c.action == 'workflow.step'
  assert c.apiUrl == 'https://api.decionis.com' && c.apiKeyCredentialsId == 'decionis-api-key'
  assert c.workspaceIdCredentialsId == 'decionis-workspace-id' && c.propagate == true
}
check('typos and bad values are refused before anything runs') {
  expectFailure({ S.governSettings([modee: 'shadow']) }, 'unknown setting')
  expectFailure({ S.governSettings([mode: 'audit']) }, 'mode must be')
  expectFailure({ S.governSettings([command: 'deploy']) }, 'command must be')
  expectFailure({ S.governSettings([apiUrl: 'http://api.example']) }, 'https')
  expectFailure({ S.governSettings([payload: '[1,2]']) }, 'JSON object')
  expectFailure({ S.governSettings([payload: '{nope']) }, 'JSON object')
  expectFailure({ S.governSettings([args: '--plan tfplan']) }, 'list of strings')
}
check('a payload map is sent as JSON') {
  assert S.governSettings([payload: [service: 'api', replicas: 3]]).payload == '{"service":"api","replicas":3}'
}
check('shell arguments survive quoting exactly') {
  List<String> nasty = ["it's", 'a b', '$(touch /tmp/pwned)', '`id`', '"q"', '--plan=tf plan']
  String line = S.governShellLine([command: 'terraform', args: nasty, policyFile: null])
  assert line.startsWith('#!/bin/sh\n"$GOVERN_BIN" terraform ')
  if (unixHost) {
    String printed = ['/bin/sh', '-c', 'GOVERN_BIN=printf; set -- ; ' + line.readLines()[1].replace('"$GOVERN_BIN" terraform', 'printf "%s\\n"')].execute().text
    assert printed.readLines() == nasty
  }
}
check('PowerShell arguments are single-quoted and the exit code passes through') {
  String line = S.governPowerShellLine([command: 'run', args: ["it's"], policyFile: ''])
  assert line == "& \$env:GOVERN_BIN run '--policy-file=' 'it''s'\nexit \$LASTEXITCODE\n"
}
check('a cleared policy file is a flag; an unset one is govern\'s default') {
  assert S.governShellLine([command: 'run', args: [], policyFile: '']).contains('--policy-file=')
  assert !S.governShellLine([command: 'run', args: [], policyFile: null]).contains('--policy-file')
}
check('the environment carries the settings, never the key') {
  Map c = S.governSettings([mode: 'shadow', action: 'production-deploy', run: './deploy.sh', workspaceId: 'ws-1', escalation: 'none', approver: 'x'])
  Map<String, String> vars = S.governEnvironment(c, '/bin/govern', '/tmp/out.env').collectEntries { String s -> int at = s.indexOf('='); [(s.substring(0, at)): s.substring(at + 1)] }
  assert vars.GOVERN_MODE == 'shadow' && vars.GOVERN_ACTION == 'production-deploy' && vars.GOVERN_RUN == './deploy.sh'
  assert vars.DECIONIS_TENANT_ID == 'ws-1' && vars.GOVERN_OUTPUT_FILE == '/tmp/out.env' && vars.GOVERN_BIN == '/bin/govern'
  assert vars.GOVERN_APPROVER == '' && vars.GOVERN_AI == 'on'
  assert !vars.containsKey('DECIONIS_API_KEY') && !vars.containsKey('GOVERN_HOST')
  Map t = S.governSettings([command: 'terraform', run: 'ignored'])
  assert S.governEnvironment(t, 'g', 'o').contains('GOVERN_RUN=')
}
check('the pin is read, and a mirror must be https') {
  Map pin = S.governPin(new File(lib, 'resources/com/decionis/govern/release.json').text, '')
  assert pin.version ==~ /\d+\.\d+\.\d+/ && pin.tag.startsWith('v') && pin.sha256.size() == 5
  assert S.governPin('{"version":"2.3.0","tag":"v1.8.0","base":"https://x.example/"}', 'https://mirror.example/r/').base == 'https://mirror.example/r'
  expectFailure({ S.governPin('{"version":"2.3.0","tag":"v1.8.0","base":"https://x.example"}', 'http://mirror.example') }, 'https')
  assert S.governSumVariables(['linux-x64': 'a' * 64]) == ["GOVERN_SUM_LINUX_X64=${'a' * 64}"]
}
check('the Jenkins library pins the same release as the repository root') {
  assert new File(lib, 'resources/com/decionis/govern/release.json').text == new File(lib.parentFile, 'govern.release.json').text
}
check('govern\'s dotenv outputs become the returned map') {
  Map out = S.governParseOutputs('GOVERN_DECISION=ALLOW\nGOVERN_DOSSIER_ID=dos_1\nGOVERN_REASON_CODES=A,B\nGOVERN_UNKNOWN=x\nnot a line\n')
  assert out == [decision: 'ALLOW', dossierId: 'dos_1', reasonCodes: 'A,B']
}

// --- the step on a Windows agent (scripts captured, not run) ---------------
check('on Windows the step installs and runs through PowerShell') {
  FakePipeline fake = new FakePipeline(lib: lib, tmp: File.createTempDir('governRun', ''), unix: false,
    credentials: ['decionis-api-key': 'k', 'decionis-workspace-id': 'w'])
  Map result = newStep(fake, loader, compiler).call([mode: 'shadow', run: './deploy.ps1'])
  assert fake.calls*.kind == ['powershell', 'powershell']
  assert fake.calls[0].script.contains('GOVERN_SUM_WINDOWS_X64') && fake.calls[0].env.GOVERN_SUM_WINDOWS_X64 ==~ /[0-9a-f]{64}/
  assert fake.calls[1].script.startsWith('& $env:GOVERN_BIN run')
  assert fake.calls[1].env.GOVERN_BIN == 'C:\\agent\\govern\\govern.exe'
  assert fake.calls[1].env.DECIONIS_API_KEY == 'k' && fake.calls[1].env.DECIONIS_TENANT_ID == 'w'
  assert result.status == 0 && fake.env.GOVERN_STATUS == '0'
}
check('a missing credential stops the step before govern runs') {
  FakePipeline fake = new FakePipeline(lib: lib, tmp: File.createTempDir('governRun', ''), unix: false, credentials: [:])
  expectFailure({ newStep(fake, loader, compiler).call([mode: 'shadow']) }, 'decionis-api-key')
  assert fake.calls.size() == 1 // the install, not govern
}

// --- the real install script and the real binary ---------------------------
if (unixHost && !offline) {
  Map<String, String> base = [PATH: System.getenv('PATH'), HOME: System.getenv('HOME'), JENKINS_URL: 'https://ci.example/', BUILD_NUMBER: '7', JOB_NAME: 'govern-test']
  File shared = File.createTempDir('governRun', '')

  check('shadow: the pinned release is downloaded, verified and run; outputs come back') {
    FakePipeline fake = new FakePipeline(lib: lib, tmp: shared, baseEnv: base, credentials: ['decionis-api-key': '', 'decionis-workspace-id': ''])
    Map result = newStep(fake, loader, compiler).call([mode: 'shadow', action: 'production-deploy', run: 'echo gated-command-ran'])
    assert result.status == 0
    assert result.mode == 'SHADOW' && result.executed == 'true'
    assert fake.env.GOVERN_EXECUTED == 'true' && fake.env.GOVERN_STATUS == '0'
    assert !new File(fake.calls[1].env.GOVERN_OUTPUT_FILE as String).exists() : 'the outputs file is removed'
  }
  check('a second run reuses the kept archive only after checking it against the pin') {
    FakePipeline fake = new FakePipeline(lib: lib, tmp: shared, baseEnv: base, credentials: ['decionis-api-key': '', 'decionis-workspace-id': ''])
    assert newStep(fake, loader, compiler).call([mode: 'shadow', run: 'true']).status == 0
  }
  check('enforce without a key: govern refuses, the command never runs, the step fails') {
    FakePipeline fake = new FakePipeline(lib: lib, tmp: shared, baseEnv: base, credentials: ['decionis-api-key': '', 'decionis-workspace-id': ''])
    File marker = new File(shared, 'should-not-exist')
    expectFailure({ newStep(fake, loader, compiler).call([run: "touch '${marker.path}'"]) }, 'exited 1')
    assert !marker.exists()
    FakePipeline quiet = new FakePipeline(lib: lib, tmp: shared, baseEnv: base, credentials: ['decionis-api-key': '', 'decionis-workspace-id': ''])
    assert newStep(quiet, loader, compiler).call([run: "touch '${marker.path}'", propagate: false]).status == 1
    assert !marker.exists()
  }
  check('a pin that disagrees with the release is refused before anything runs') {
    File other = File.createTempDir('governRun', '')
    FakePipeline fake = new FakePipeline(lib: lib, tmp: other, baseEnv: base, credentials: ['decionis-api-key': '', 'decionis-workspace-id': ''])
    String real = new File(lib, 'resources/com/decionis/govern/release.json').text
    fake.resource = { String path -> path.endsWith('release.json') ? real.replaceAll(/"(darwin|linux)-(arm64|x64)": "[0-9a-f]{64}"/, '"$1-$2": "' + ('0' * 64) + '"') : new File(lib, "resources/${path}").text }
    expectFailure({ newStep(fake, loader, compiler).call([mode: 'shadow', run: 'true']) }, 'exit code 1')
    assert fake.calls.size() == 1
  }
  check('a kept archive that was altered is replaced, not run') {
    File store = new File(shared, "govern/${S.governPin(new File(lib, 'resources/com/decionis/govern/release.json').text, '').version}")
    File archive = store.listFiles().collectMany { it.listFiles().findAll { f -> f.name.endsWith('.tar.gz') } as List }.first()
    archive.append('tampered')
    FakePipeline fake = new FakePipeline(lib: lib, tmp: shared, baseEnv: base, credentials: ['decionis-api-key': '', 'decionis-workspace-id': ''])
    assert newStep(fake, loader, compiler).call([mode: 'shadow', run: 'true']).status == 0
  }
} else {
  println "# skipped the real install and binary cases (${offline ? 'GOVERN_TEST_OFFLINE=1' : 'not a Unix host'})"
}

println "# pass ${passed}"
println "# fail ${failures.size()}"
if (failures) System.exit(1)

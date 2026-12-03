#!/usr/bin/env ruby
# Run with the iOS bundle after pod install. Inspect the generated projects
# and compiler inputs that Xcode will consume.
require 'digest'
require 'json'
require 'pathname'
require 'shellwords'
require 'xcodeproj'

ios = Pathname.new(ARGV.fetch(0, '.')).realpath
project = Xcodeproj::Project.open(ios.join('MindPattern.xcodeproj'))
checks = []
check = lambda do |name, actual, expected|
  checks << { name: name, passed: actual == expected, actual: actual, expected: expected }
end

%w[MindPattern MindPatternNativeTests].each do |name|
  target = project.targets.find { |candidate| candidate.name == name }
  check.call("#{name} target exists", !target.nil?, true)
  next unless target

  support = "Pods/Target Support Files/Pods-#{name}"
  expected_provider = ios.join(support, 'ExpoModulesProvider.swift')
  refs = target.source_build_phase.files_references.compact
  providers = refs.select { |file| file.real_path.expand_path == expected_provider }.length
  check.call("#{name} compiles exactly its own generated modules provider", providers, 1)
  phases = target.shell_script_build_phases.select { |phase| phase.name == '[Expo] Configure project' }
  check.call("#{name} has one configure phase", phases.size, 1)
  phase = phases.first
  if phase
    check.call("#{name} generates modules before Swift compilation",
               target.build_phases.index(phase) < target.build_phases.index(target.source_build_phase), true)
    check.call("#{name} refreshes the provider on an incremental build", phase.always_out_of_date, '1')
    check.call("#{name} declares its generated provider output",
               phase.output_paths, ["$(SRCROOT)/#{support}/ExpoModulesProvider.swift"])
    paths = ['.xcode.env', '.xcode.env.local', "#{support}/expo-configure-project.sh"]
    entitlements = target.build_configurations.filter_map { |config| config.build_settings['CODE_SIGN_ENTITLEMENTS'] }
    paths.push(entitlements.first) unless entitlements.empty?
    check.call("#{name} declares its configuration, entitlements and generator inputs",
               phase.input_paths.sort, paths.map { |file| "$(SRCROOT)/#{file}" }.sort)
    check.call("#{name} support script is executable", ios.join(support, 'expo-configure-project.sh').executable?, true)
  end

  target.build_configurations.each do |config|
    flags = Shellwords.split(Array(config.build_settings['OTHER_SWIFT_FLAGS']).join(' '))
    check.call("#{name} #{config.name} inherits Swift compiler flags", flags.count('$(inherited)'), 1)
    named_modes = %w[EXPO_CONFIGURATION_DEBUG EXPO_CONFIGURATION_RELEASE]
    defines = flags.each_with_index.filter_map do |flag, index|
      next unless flag.start_with?('-D')
      value = flag == '-D' ? flags[index + 1] : flag.delete_prefix('-D')
      value if named_modes.include?(value)
    end
    expected_define = config.name == 'Debug' ? 'EXPO_CONFIGURATION_DEBUG' : 'EXPO_CONFIGURATION_RELEASE'
    check.call("#{name} #{config.name} selects the correct Expo compile configuration",
               defines, [expected_define])
  end

  check.call("#{name} generated Swift provider exists", expected_provider.file?, true)
  if expected_provider.file?
    modules = expected_provider.read.scan(/\(module:\s*([\w.]+)\.self,/).flatten
    %w[AssetModule AudioModule FileSystemModule FontLoaderModule SharingModule].each do |required|
      check.call("#{name} registers #{required}", modules.count(required), 1)
    end
  end
end

# The Swift plugins must resolve inside this installed dependency tree. A
# framework with no Expo core dependency must not inherit the plugin.
plugin = ios.parent.join('node_modules/@expo/expo-modules-macros-plugin/apple/ExpoModulesMacros-tool')
%w[ExpoModulesCore Expo ExpoAudio React-Core].each do |name|
  %w[debug release].each do |configuration|
    file = ios.join('Pods/Target Support Files', name, "#{name}.#{configuration}.xcconfig")
    check.call("#{name} #{configuration} has a compiler configuration", file.file?, true)
    next unless file.file?

    value = Xcodeproj::Config.new(file).attributes.fetch('OTHER_SWIFT_FLAGS', '')
    flags = Shellwords.split(value)
    plugins = flags.each_cons(4).select { |a, b, c, _| [a, b, c] == %w[-Xfrontend -load-plugin-executable -Xfrontend] }.map(&:last)
    expo = plugins.select { |entry| entry.end_with?('#ExpoModulesMacros') }
    expected = name == 'React-Core' ? [] : ["#{plugin}#ExpoModulesMacros"]
    check.call("#{name} #{configuration} resolves only its applicable Expo macro plugin", expo, expected)
  end
end
check.call('Expo macro tool is executable', plugin.executable?, true)
puts JSON.pretty_generate(checks: checks, passed: checks.count { |x| x[:passed] }, failed: checks.count { |x| !x[:passed] })
exit(checks.all? { |x| x[:passed] } ? 0 : 1)

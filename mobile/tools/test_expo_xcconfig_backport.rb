require 'pathname'
require 'tmpdir'
require 'shellwords'
require 'open3'
require 'json'
require 'cocoapods'
require 'minitest/autorun'

module_path = if ARGV.first == '--module'
  ARGV.shift
  raise 'missing module path' if ARGV.empty?
  ARGV.shift
else
  File.expand_path('../node_modules/expo-modules-autolinking/scripts/ios/project_integrator.rb', __dir__)
end
require File.expand_path('../node_modules/expo-modules-autolinking/scripts/ios/constants', __dir__)
require File.expand_path('../node_modules/expo-modules-autolinking/scripts/ios/precompiled_modules', __dir__)
load File.realpath(module_path)

class ExpoXcconfigBackportTest < Minitest::Test
  def setup
    @directory = Dir.mktmpdir('expo-xcconfig-regression-')
    @path = Pathname.new(@directory) + 'fixture.debug.xcconfig'
    @macro = '-Xfrontend -load-plugin-executable -Xfrontend "/private/Plugin#Plugin"'
    map = '"-fmodule-map-file=$(PODS_ROOT)/React-Core-prebuilt/Headers/module.modulemap"'
    @disk = {
      'HEADER_SEARCH_PATHS' => '$(inherited) "$(PODS_ROOT)/React-Core-prebuilt/Headers"',
      'OTHER_CFLAGS' => '$(inherited) ' + map,
      'OTHER_CPLUSPLUSFLAGS' => '$(inherited) -DRCT_NEW_ARCH_ENABLED=1 ' + map,
      'OTHER_SWIFT_FLAGS' => '$(inherited) -DRCT_NEW_ARCH_ENABLED -Xcc ' + map,
      'EXISTING_POST_INSTALL_SENTINEL' => 'preserved'
    }
    @memory = { 'OTHER_SWIFT_FLAGS' => '$(inherited) -DRCT_NEW_ARCH_ENABLED' }
    @settings = Struct.new(:xcconfig).new(Xcodeproj::Config.new(@memory))
  end

  def teardown
    FileUtils.remove_entry(@directory)
  end

  def test_removes_a_retired_group_containing_a_path_named_source
    project_path = Pathname.new(@directory) + 'Patient.xcodeproj'
    project = Xcodeproj::Project.new(project_path)
    group = project.main_group.new_group('RetiredProvider')
    source = group.new_file('Provider.swift')
    assert_nil source.name
    assert_equal 'Provider.swift', source.display_name

    Expo::ProjectIntegrator.recursively_remove_group(group)
    project.save
    saved = Xcodeproj::Project.open(project_path)
    refute_includes saved.objects_by_uuid.keys, group.uuid
    refute_includes saved.objects_by_uuid.keys, source.uuid
  end

  def test_saved_target_conditions_follow_configuration_switches_without_changing_custom_symbols
    root = Pathname.new(@directory)
    project = Xcodeproj::Project.new(root + 'Client.xcodeproj')
    target = project.new_target(:application, 'Client', :ios, '16.4')
    debug = target.build_configurations.find { |config| config.name == 'Debug' }
    release = target.build_configurations.find { |config| config.name == 'Release' }
    custom = '$(inherited) -D CLIENT_CUSTOM -DEXPO_CONFIGURATION_RELEASE_EXTRA -I"Header Folder"'
    debug.build_settings['OTHER_SWIFT_FLAGS'] = "#{custom} -D EXPO_CONFIGURATION_RELEASE -DEXPO_CONFIGURATION_DEBUG"
    release.build_settings['OTHER_SWIFT_FLAGS'] = ['$(inherited)', '-DCUSTOM', '-D', 'EXPO_CONFIGURATION_DEBUG']
    project.save
    twice = lambda do
      2.times do
        current = Xcodeproj::Project.open(project.path)
        Expo::ProjectIntegrator.set_autolinking_configuration(current)
        current.save
      end
      Xcodeproj::Project.open(project.path).native_targets.first.build_configurations.to_h do |config|
        [config.name, config.build_settings.fetch('OTHER_SWIFT_FLAGS')]
      end
    end

    result = twice.call
    assert_equal "#{custom} -D EXPO_CONFIGURATION_DEBUG", result.fetch('Debug')
    actual_release = result.fetch('Release')
    assert_equal ['$(inherited)', '-DCUSTOM', '-D', 'EXPO_CONFIGURATION_RELEASE'],
                 actual_release.is_a?(Array) ? actual_release : Shellwords.split(actual_release)
    # Persist the previous Debug state on the Release target, as happens when a
    # project creates a Release configuration from a saved Debug configuration.
    reopened = Xcodeproj::Project.open(project.path)
    release = reopened.native_targets.first.build_configurations.find { |config| config.name == 'Release' }
    release.build_settings['OTHER_SWIFT_FLAGS'] = result.fetch('Debug')
    reopened.save
    assert_equal "#{custom} -D EXPO_CONFIGURATION_RELEASE", twice.call.fetch('Release')
  end

  def test_project_without_a_provider_remains_free_of_generated_groups
    project = Xcodeproj::Project.new(Pathname.new(@directory) + 'Standalone.xcodeproj')
    target = Struct.new(:target_definition).new(Struct.new(:autolinking_manager).new(nil))
    assert_nil Expo::ProjectIntegrator.modules_providers_group(project)
    Expo::ProjectIntegrator.integrate_targets_in_project([target], project)
    assert_nil project.main_group['ExpoModulesProviders']
  end

  def test_missing_swift_flags_still_inherit_the_parent_configuration
    settings = Struct.new(:xcconfig).new(Xcodeproj::Config.new({}))
    Expo::ProjectIntegrator.append_macro_flags(settings, @path, @macro)
    assert_equal "$(inherited) #{@macro}", Xcodeproj::Config.new(@path).attributes.fetch('OTHER_SWIFT_FLAGS')
  end

  def test_generator_receives_each_quoted_argument_and_each_explicit_project_path
    pods = Pathname.new(@directory) + 'Pods'
    pods.mkpath
    argv_path = Pathname.new(@directory) + 'actual-args.json'
    # The Node boundary records argv from the generated executable shell script.
    node = Pathname.new(@directory) + 'record node arguments'
    node.write("#!#{RbConfig.ruby}\nrequire 'json'\nFile.write(ENV.fetch('RECORDED_ARGV'), JSON.generate(ARGV))\n")
    node.chmod(0o700)
    (pods.parent + '.xcode.env').write("export NODE_BINARY=#{Shellwords.escape(node.to_s)}\n")
    names = ['Package A', 'Package B']
    packages = names.map { |name| Struct.new(:name).new(name) }
    manager = Struct.new(:base_command_args, :platform_name, :packages_to_generate, :custom_app_root,
                         :get_podfile_properties_path).new(['--option', 'fixture value'], 'Apple', packages,
                                                          '/custom app', '/config folder/Podfile.props')
    script = pods + 'configure.sh'
    script.write(Expo::ProjectIntegrator.generate_support_script(manager, 'App Target', '/output path/Provider.swift',
                                                                 '/signing/App.entitlements'))
    stdout, stderr, status = Open3.capture3({'PODS_ROOT' => pods.to_s, 'RECORDED_ARGV' => argv_path.to_s},
                                           'bash', script.to_s)
    assert status.success?, stdout + stderr
    expected = ['--no-warnings', '--eval', "require('expo/bin/autolinking')", 'expo-modules-autolinking',
                'generate-modules-provider', '--option', 'fixture value', '--target', '/output path/Provider.swift',
                '--target-name', 'App Target', '--entitlement', '/signing/App.entitlements', '--app-root', '/custom app',
                '--podfile-properties-file-path', '/config folder/Podfile.props', '--platform', 'apple',
                '--packages', *names]
    assert_equal expected, JSON.parse(argv_path.read)
  end

  def test_integrator_uses_the_first_declared_entitlements_in_the_installed_build_phase
    root = Pathname.new(@directory)
    project = Xcodeproj::Project.new(root + 'Patient.xcodeproj')
    native = project.new_target(:application, 'Patient', :ios, '16.4')
    native.build_configurations.each_with_index do |configuration, index|
      configuration.build_settings['CODE_SIGN_ENTITLEMENTS'] = "Signing/Set#{index}.entitlements"
    end
    support = root + 'Target Support Files'
    support.mkpath
    target = Struct.new(:support_files_dir, :target_definition).new(support, Struct.new(:name).new('Patient'))
    manager = Struct.new(:base_command_args, :platform_name, :packages_to_generate, :custom_app_root,
                         :get_podfile_properties_path).new([], 'Apple', [], nil, '/local/config.json')
    manager.define_singleton_method(:modules_provider_path) { |_target| root + 'Generated.swift' }
    Expo::ProjectIntegrator.integrate_build_script(manager, project, target, native)
    installed = native.shell_script_build_phases.find { |phase| phase.name == '[Expo] Configure project' }
    assert_includes installed.input_paths, '$(SRCROOT)/Signing/Set0.entitlements'
    refute_includes installed.input_paths, '$(SRCROOT)/Signing/Set1.entitlements'
    assert_includes installed.output_paths, '$(SRCROOT)/Generated.swift'
  end

  def test_source_pod_fallback_resolves_the_installed_plugin_for_library_and_test_specs
    root = Pathname.new(@directory)
    core = root + 'node_modules/expo-modules-core'
    plugin = root + 'node_modules/@expo/expo-modules-macros-plugin'
    core.mkpath
    plugin.mkpath
    (plugin + 'package.json').write('{"name":"@expo/expo-modules-macros-plugin"}')
    definition = Pod::Specification.new do |spec|
      spec.name = 'ExpoModulesCore'
      spec.version = '1.0.0'
      spec.test_spec('Unit') { |test| test.source_files = 'Tests/*.swift' }
    end
    test_spec = definition.test_specs.first
    settings = Struct.new(:xcconfig).new(Xcodeproj::Config.new({}))
    sandbox = Pod::Sandbox.new(root + 'Pods')
    sandbox.store_local_path('ExpoModulesCore', core, true)
    pod = Struct.new(:name, :root_spec, :sandbox, :dependencies, :build_settings, :test_specs,
                     :platform, :test_spec_build_settings_by_config).new(
      definition.name, definition, sandbox, [], {'Debug' => settings}, [test_spec],
      Pod::Platform.new(:ios, '16.4'), {test_spec.name => {'Debug' => Struct.new(:xcconfig).new(Xcodeproj::Config.new({}))}})
    pod.define_singleton_method(:xcconfig_path) { |variant| root + "#{variant}.xcconfig" }
    pod.define_singleton_method(:subspec_label) { |selected| selected.name.split('/').last }
    unrelated = Struct.new(:name, :dependencies).new('Unrelated', [])
    aggregate = Struct.new(:pod_targets).new([unrelated, pod])
    variants = %w[Debug Unit-Unit.Debug]
    verify_flags = lambda do |expected_plugin|
      expected = %($(inherited) -Xfrontend -load-plugin-executable -Xfrontend "#{expected_plugin.realpath}/apple/ExpoModulesMacros-tool#ExpoModulesMacros")
      variants.each do |variant|
        config = root + "#{variant}.xcconfig"
        assert config.file?, "missing #{variant} xcconfig"
        assert_equal expected, Xcodeproj::Config.new(config).attributes.fetch('OTHER_SWIFT_FLAGS')
      end
    end

    # With no precompiled artifact, resolve against the ordinary source pod.
    Expo::PrecompiledModules.stub(:package_root_for, nil) do
      Expo::ProjectIntegrator.integrate_core_macro_plugins([aggregate])
    end
    verify_flags.call(plugin)

    # A precompiled Core package can carry a different macros-plugin installation.
    # The unrelated source pod remains present and resolvable in both cases.
    alternate_core = root + 'prebuilt/node_modules/expo-modules-core'
    alternate_plugin = root + 'prebuilt/node_modules/@expo/expo-modules-macros-plugin'
    alternate_core.mkpath
    alternate_plugin.mkpath
    (alternate_plugin + 'package.json').write('{"name":"@expo/expo-modules-macros-plugin"}')
    variants.each { |variant| (root + "#{variant}.xcconfig").unlink }
    pod.build_settings = {'Debug' => Struct.new(:xcconfig).new(Xcodeproj::Config.new({}))}
    pod.test_spec_build_settings_by_config = {test_spec.name => {'Debug' => Struct.new(:xcconfig).new(Xcodeproj::Config.new({}))}}
    roots = {'ExpoModulesCore' => alternate_core.to_s}
    Expo::PrecompiledModules.stub(:package_root_for, ->(name) { roots[name] }) do
      Expo::ProjectIntegrator.integrate_core_macro_plugins([aggregate])
    end
    verify_flags.call(alternate_plugin)
  end

  def test_empty_node_resolver_output_reports_an_actionable_installation_error
    bin = Pathname.new(@directory) + 'bin'
    bin.mkdir
    node = bin + 'node'
    node.write("#!/bin/sh\nexit 0\n")
    node.chmod(0o700)
    saved = ENV.fetch('PATH')
    ENV['PATH'] = "#{bin}:#{saved}"
    begin
      failure = assert_raises(RuntimeError) { Expo::ProjectIntegrator.resolve_macros_plugin_dir(@directory) }
      assert_includes failure.message, 'Could not resolve'
    ensure
      ENV['PATH'] = saved
    end
  end

  def append
    Expo::ProjectIntegrator.append_macro_flags(@settings, @path, @macro)
  end

  def test_preserves_all_post_install_edits_on_disk
    Xcodeproj::Config.new(@disk).save_as(@path)
    append
    expected = @disk.merge('OTHER_SWIFT_FLAGS' => @disk['OTHER_SWIFT_FLAGS'] + ' ' + @macro)
    assert_equal expected, Xcodeproj::Config.new(@path).attributes
  end

  def test_repeated_invocation_is_byte_idempotent
    Xcodeproj::Config.new(@disk).save_as(@path)
    append
    first = @path.binread
    append
    assert_equal first, @path.binread
    assert_equal 1, Xcodeproj::Config.new(@path).attributes['OTHER_SWIFT_FLAGS'].scan(@macro).length
  end

  def test_existing_macro_on_disk_keeps_every_byte
    Xcodeproj::Config.new(@disk.merge('OTHER_SWIFT_FLAGS' => @disk['OTHER_SWIFT_FLAGS'] + ' ' + @macro)).save_as(@path)
    first = @path.binread
    append
    assert_equal first, @path.binread
  end

  def test_absent_file_uses_existing_build_settings
    append
    assert_equal @memory['OTHER_SWIFT_FLAGS'] + ' ' + @macro, Xcodeproj::Config.new(@path).attributes['OTHER_SWIFT_FLAGS']
  end
end

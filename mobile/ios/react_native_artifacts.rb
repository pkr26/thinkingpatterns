require 'digest'
require 'json'
require 'uri'

module ReactNativeArtifacts
  PINS = JSON.parse(File.read(File.join(__dir__, 'react-native-artifacts.json'))).freeze
  POD_DIRECTORIES = {
    'React-Core-prebuilt' => 'ReactNativeCore-artifacts',
    'ReactNativeDependencies' => 'ReactNativeDependencies-artifacts',
    'hermes-engine' => 'hermes-engine-artifacts'
  }.freeze

  def self.verify!(pods_root, directory = nil)
    pins = PINS.select { |pin| directory.nil? || File.dirname(pin.fetch('path')) == directory }
    raise "No React Native archive pins for #{directory}" if pins.empty?
    pins.each do |pin|
      path = File.join(pods_root, pin.fetch('path'))
      unless File.file?(path) && Digest::SHA256.file(path).hexdigest == pin.fetch('sha256')
        raise "Missing or damaged React Native archive: #{path}"
      end
    end
  end

  def self.verify_frameworks!(pods_root, directory, configuration)
    pin = PINS.find do |entry|
      File.dirname(entry.fetch('path')) == directory && entry.fetch('path').end_with?("-#{configuration.downcase}.tar.gz")
    end
    raise "Unpinned framework configuration #{configuration}" unless pin
    pin.fetch('framework_binaries').each do |file, expected|
      path = File.join(pods_root, file)
      unless File.file?(path) && Digest::SHA256.file(path).hexdigest == expected
        raise "Missing or damaged iOS framework binary: #{path}"
      end
    end
  end

  def self.verify_sources!(targets)
    POD_DIRECTORIES.each do |name, directory|
      spec = targets.map(&:root_spec).find { |candidate| candidate.name == name }
      source = spec&.source
      expected = PINS.find { |pin| pin.fetch('path').start_with?(directory + '/') && pin.fetch('path').end_with?('-debug.tar.gz') }
      unless source && source[:sha256] == expected.fetch('sha256')
        raise "CocoaPods has a stale or unauthenticated specification for #{name}. Update the three pinned podspecs."
      end
    end
  end

  # CocoaPods separately fetches the debug archive to stage each pod. Supply
  # CocoaPods' native SHA-256 option so it checks those bytes before extraction.
  module PodSources
    def source=(source)
      directory = ReactNativeArtifacts::POD_DIRECTORIES[name]
      return super unless directory
      url_path = URI.parse(source.fetch(:http)).path
      pin = ReactNativeArtifacts::PINS.find do |entry|
        File.dirname(entry.fetch('path')) == directory && url_path.end_with?('/' + entry.fetch('maven_path'))
      end
      raise "Unpinned source for #{name}" unless pin
      super(source.merge(:sha256 => pin.fetch('sha256')))
    end
  end

  # React Native's own build phases replace the staged frameworks from a
  # separate archive cache. Check that cache immediately before each use.
  def self.protect_build_phases!(project)
    POD_DIRECTORIES.each do |target_name, directory|
      target = project.targets.find { |candidate| candidate.name == target_name }
      phase = target&.shell_script_build_phases&.find { |candidate| candidate.name.include?('Replace') }
      raise "Missing binary selection phase for #{target_name}" unless phase
      check = %(/usr/bin/ruby "$PODS_ROOT/../react_native_artifacts.rb" "$PODS_ROOT" "#{directory}" || exit 1)
      # A configuration marker can make React Native reuse extracted files.
      # Authenticate the selected device and simulator Mach-O bytes as well.
      verify_selection = %(/usr/bin/ruby "$PODS_ROOT/../react_native_artifacts.rb" "$PODS_ROOT" "#{directory}" "$CONFIG")
      phase.shell_script = "set -e\n#{check}\n#{phase.shell_script}\n#{verify_selection}"
    end
  end
end

if __FILE__ == $PROGRAM_NAME
  if ARGV.length == 3
    ReactNativeArtifacts.verify_frameworks!(*ARGV)
  else
    ReactNativeArtifacts.verify!(*ARGV)
  end
end

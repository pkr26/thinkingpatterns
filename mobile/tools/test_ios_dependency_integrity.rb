require 'tmpdir'
require 'fileutils'
require 'minitest/autorun'
require 'cocoapods'
require_relative '../ios/react_native_artifacts'
require_relative '../ios/active_support_inflector_fix'

class IOSDependencyIntegrityTest < Minitest::Test
  def test_archive_pins_cover_downloads_and_both_build_variants
    ReactNativeArtifacts::POD_DIRECTORIES.each do |pod, directory|
      pins = ReactNativeArtifacts::PINS.select { |pin| File.dirname(pin.fetch('path')) == directory }
      assert_equal %w[debug release], pins.map { |pin| pin.fetch('path')[/-(debug|release)\.tar\.gz$/, 1] }.sort
      spec = Pod::Spec.new { |s| s.name = pod }
      spec.extend(ReactNativeArtifacts::PodSources)
      pins.each do |pin|
        spec.source = { :http => 'https://repo.maven.apache.org/maven2/' + pin.fetch('maven_path') }
        assert_equal pin.fetch('sha256'), spec.source[:sha256]
      end
      assert_raises(RuntimeError) { spec.source = { :http => 'https://repo.maven.apache.org/maven2/unknown' } }
    end
  end

  def test_cache_must_match_pinned_bytes
    pin = ReactNativeArtifacts::PINS.first
    Dir.mktmpdir do |root|
      path = File.join(root, pin.fetch('path'))
      FileUtils.mkdir_p(File.dirname(path))
      assert_raises(RuntimeError) { ReactNativeArtifacts.verify!(root, File.dirname(pin.fetch('path'))) }
      File.binwrite(path, 'different fixture archive')
      assert_raises(RuntimeError) { ReactNativeArtifacts.verify!(root, File.dirname(pin.fetch('path'))) }
    end
  end

  def test_inflector_uses_upstream_backport_in_pod_process
    assert_equal CocoaPodsInflectorFix, ActiveSupport::Inflector.method(:safe_constantize).owner
    assert_equal String, ActiveSupport::Inflector.safe_constantize('::String')
    assert_nil ActiveSupport::Inflector.safe_constantize('UnknownExample::Thing')
    receiver = Class.new do
      include CocoaPodsInflectorFix
      def constantize(name)
        raise LoadError, name.start_with?('Example') ? 'Unable to autoload constant Example' : 'missing dependency'
      end
    end.new
    assert_nil receiver.safe_constantize('Example::Thing')
    assert_raises(LoadError) { receiver.safe_constantize('Different') }
  end
end

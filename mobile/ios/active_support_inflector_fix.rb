# CocoaPods Core requires Active Support < 8. Backport Rails' fix for
# CVE-2026-126080 while that requirement excludes the fixed 8.x releases.
# https://github.com/rails/rails/commit/95aa9e416016524956d4904fed96eaed079580bb
require 'active_support/inflector'

module CocoaPodsInflectorFix
  def safe_constantize(camel_cased_word)
    constantize(camel_cased_word)
  rescue NameError => e
    raise if e.name && !(camel_cased_word.to_s.split('::').include?(e.name.to_s) ||
      e.name.to_s == camel_cased_word.to_s)
  rescue LoadError => e
    message = e.respond_to?(:original_message) ? e.original_message : e.message
    constant_name = camel_cased_word.split('::').find { |part| !part.empty? } || camel_cased_word
    raise unless message.include?("Unable to autoload constant #{constant_name}")
  end
end

ActiveSupport::Inflector.prepend(CocoaPodsInflectorFix) if Gem.loaded_specs.fetch('activesupport').version < Gem::Version.new('8.0.5.2')

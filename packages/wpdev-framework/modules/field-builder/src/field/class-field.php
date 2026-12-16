<?php
/**
 * Describes a field and contains helper functions for sanitization and validation.
 *
 * @package WPDev
 * @subpackage UI
 * @since 2.0.0
 */

namespace WPDevFramework\UI;

// Exit if accessed directly
defined('ABSPATH') || exit;

/**
 * Describes a field and contains helper functions for sanitization and validation.
 *
 * @since 2.0.0
 */
class Field implements \JsonSerializable {

	/**
	 * Holds the attributes of this field.
	 *
	 * @since 2.0.0
	 * @var array
	 */
	protected $atts = array();

	/**
	 * Holds the value of the settings represented by this field.
	 *
	 * @since 2.0.0
	 * @var mixed
	 */
	protected $value = null;

	/**
	 * Set and the attributes passed via the constructor.
	 *
	 * @since 2.0.0
	 *
	 * @param string $id Field id. This is going to be used to retrieve the value from the database later.
	 * @param array  $atts Field attributes.
	 */
	public function __construct($id, $atts) {

		$this->set_attributes($id, $atts);

		$is_lazy_value = isset( $atts['value'] ) && (
			$atts['value'] instanceof \Closure
			|| ( is_object( $atts['value'] ) && is_callable( $atts['value'] ) )
			|| ( is_string( $atts['value'] ) && strncmp( $atts['value'], 'wpdev_get_', strlen( 'wpdev_get_' ) ) === 0 && is_callable( $atts['value'] ) )
		);

		if ( isset( $atts['value'] ) && ! $is_lazy_value ) {
			$this->set_value( $atts['value'] );
		}

	} // end __construct;

	/**
	 * Set and the attributes passed via the constructor.
	 *
	 * @since 2.0.0
	 *
	 * @param string $id Field id. This is going to be used to retrieve the value from the database later.
	 * @param array  $atts Field attributes.
	 * @return void
	 */
	public function set_attributes($id, $atts) {

		$this->atts = wp_parse_args($atts, array(
			'id'                => $id,
			'type'              => 'text',
			'icon'              => 'dashicons-wpdev-cog',
			'action'            => false,
			'form'              => false,
			'title'             => false,
			'img'               => false,
			'desc'              => false,
			'content'           => false,
			'display_value'     => false,
			'default_value'     => false,
			'tooltip'           => false,
			'args'              => false,
			'sortable'          => false,
			'placeholder'       => false,
			'options'           => false,
			'options_template'  => false,
			'require'           => false,
			'button'            => false,
			'width'             => false,
			'rules'             => false,
			'min'               => false,
			'max'               => false,
			'allow_html'        => false,
			'append'            => false,
			'order'             => false,
			'dummy'             => false,
			'disabled'          => false,
			'capability'        => false,
			'visible'           => true,
			'edit'              => false,
			'copy'              => false,
			'validation'        => false,
			'meter'             => false,
			'href'              => false,
			'raw'               => false,
			'money'             => false,
			'stacked'           => false, // If the field is inside a restricted container
			'columns'           => 1,
			'classes'           => '',
			'wrapper_classes'   => '',
			'html_attr'         => array(),
			'wrapper_html_attr' => array(),
			'sub_fields'        => array(),
			'prefix'            => '',
			'suffix'            => '',
			'prefix_html_attr'  => array(),
			'suffix_html_attr'  => array(),
			'safe_transport'    => false,
		));

		// Repeater fields default to sortable = true unless explicitly configured.
		if ( isset( $this->atts['type'] ) && 'repeater' === $this->atts['type'] && ! isset( $atts['sortable'] ) ) {
			$this->atts['sortable'] = true;
		}

		// WYSIWYG / wp_editor fields default to allow_html = true unless explicitly configured.
		if ( isset( $this->atts['type'] ) && in_array( $this->atts['type'], array( 'wp_editor', 'wysiwyg' ), true ) && ! isset( $atts['allow_html'] ) ) {
			$this->atts['allow_html'] = true;
		}

		if ( ! empty( $this->atts['safe_transport'] ) ) {
			if ( ! isset( $this->atts['html_attr'] ) || ! is_array( $this->atts['html_attr'] ) ) {
				$this->atts['html_attr'] = array();
			}
			$this->atts['html_attr']['data-safe-transport'] = 'base64';
		}

	} // end set_attributes;

	/**
	 * Set a particular attribute.
	 *
	 * @since 2.0.0
	 *
	 * @param string $att The attribute name.
	 * @param mixed  $value The new attribute value.
	 * @return void
	 */
	public function set_attribute($att, $value) {

		$this->atts[$att] = $value;

	} // end set_attribute;

	/**
	 * Returns the list of field attributes.
	 *
	 * @since 2.0.0
	 * @return array
	 */
	public function get_attributes() {

		return $this->atts;

	} // end get_attributes;

	/**
	 * Makes sure old fields remain compatible.
	 *
	 * We are making some field type name changes in 2.0.
	 * This method lists an array with aliases in the following format:
	 *
	 * - old_type_name => new_type_name.
	 *
	 * We throw a deprecation notice to make sure developers update their code appropriately.
	 *
	 * @since 2.0.0
	 * @return string
	 */
	public function get_compat_template_name() {

		$aliases = array(
			'heading'             => 'header',
			'heading_collapsible' => 'header',
			'select2'             => 'select',
			'checkbox'            => 'toggle',
			'upload'              => 'image',
			'file'                => 'image',
			'media'               => 'image',
			'wysiwyg'             => 'wp_editor',
			// settings/fields has field-color.php; admin-pages chrome uses field-color-picker.php.
			'color'               => 'color-picker',
			'embed'               => 'textarea',
			'model'               => 'text',
			'number'              => 'text',
			'url'                 => 'text',
			'email'               => 'text',
			'password'            => 'text',
			'tel'                 => 'text',
		);

		$deprecated = array(
			'heading',
			'heading_collapsible',
			'select2',
		);

		if (array_key_exists($this->type, $aliases)) {

			$new_type_name = $aliases[$this->type];

			if (array_key_exists($this->type, $deprecated)) {

				// translators: The %1$s placeholder is the old type name, the second, the new type name.
				_doing_it_wrong('wpdev_add_field', sprintf(__('The field type "%1$s" is no longer supported, use "%2$s" instead.'), $this->type, $new_type_name), '2.0.0');

			} // end if;

			/*
			 * Back Compat for Select2 Fields
			 */
			if ($this->type === 'select2') {

				$this->atts['html_attr']['data-selectize'] = 1;
				$this->atts['html_attr']['multiple']       = 1;

			} // end if;

			return $new_type_name;

		} // end if;

		return false;

	} // end get_compat_template_name;

	/**
	 * Returns the template name for a field.
	 *
	 * We use this to go to the views folder and fetch the HTML template.
	 * The return here is not an absolute path, as the folder depends on the view the form is using.
	 *
	 * @see \WPDevFramework\UI\Forms
	 *
	 * @since 2.0.0
	 * @return string
	 */
	public function get_template_name() {

		$compat_name = $this->get_compat_template_name();

		$view_name = $compat_name ? $compat_name : $this->type;

		return str_replace('_', '-', (string) $view_name);

	} // end get_template_name;

	/**
	 * Returns attributes as class properties.
	 *
	 * @since 2.0.0
	 *
	 * @param string $att Attribute to retrieve.
	 * @return mixed
	 */
	public function __get($att) {

		$allowed_callable = array(
			'title',
			'desc',
			'content',
			'display_value',
			'default_value',
			'tooltip',
			'options',
			'require',
			'validation',
			'value',
			'html_attr',
			'img',
		);

		if ( 'value' === $att ) {
			if ( null !== $this->value ) {
				if ( $this->value instanceof \Closure || ( is_object( $this->value ) && is_callable( $this->value ) ) ) {
					$this->value = call_user_func( $this->value, $this );
				} elseif ( is_string( $this->value ) && strncmp( $this->value, 'wpdev_get_', strlen( 'wpdev_get_' ) ) === 0 && is_callable( $this->value ) ) {
					$this->value = call_user_func( $this->value, $this );
				}
				return $this->value;
			}
			if ( isset( $this->atts['value'] ) ) {
				$val = $this->atts['value'];
				$allow_callable_prefix = is_string( $val ) && strncmp( $val, 'wpdev_get_', strlen( 'wpdev_get_' ) ) === 0 && is_callable( $val );
				$allow_callable_method = is_array( $val ) && is_callable( $val );
				if ( $allow_callable_prefix || $allow_callable_method || is_a( $val, \Closure::class ) ) {
					return call_user_func( $val, $this );
				}
				return $val;
			}
			if ( function_exists( 'wpdev_get_setting' ) ) {
				$sentinel = new \stdClass();
				$saved    = wpdev_get_setting( $this->id, $sentinel );
				if ( $saved !== $sentinel && null !== $saved ) {
					return $saved;
				}
			}
			if ( isset( $this->atts['default'] ) ) {
				$def = $this->atts['default'];
				if ( is_a( $def, \Closure::class ) || ( is_string( $def ) && strncmp( $def, 'wpdev_get_', strlen( 'wpdev_get_' ) ) === 0 && is_callable( $def ) ) ) {
					return call_user_func( $def, $this );
				}
				return $def;
			}
			if ( isset( $this->atts['default_value'] ) ) {
				$def = $this->atts['default_value'];
				if ( is_a( $def, \Closure::class ) || ( is_string( $def ) && strncmp( $def, 'wpdev_get_', strlen( 'wpdev_get_' ) ) === 0 && is_callable( $def ) ) ) {
					return call_user_func( $def, $this );
				}
				return $def;
			}
			return false;
		}

		if ( 'default' === $att ) {
			if ( isset( $this->atts['default'] ) ) {
				$def = $this->atts['default'];
				if ( is_a( $def, \Closure::class ) || ( is_string( $def ) && strncmp( $def, 'wpdev_get_', strlen( 'wpdev_get_' ) ) === 0 && is_callable( $def ) ) ) {
					return call_user_func( $def, $this );
				}
				return $def;
			}
			if ( isset( $this->atts['default_value'] ) ) {
				$def = $this->atts['default_value'];
				if ( is_a( $def, \Closure::class ) || ( is_string( $def ) && strncmp( $def, 'wpdev_get_', strlen( 'wpdev_get_' ) ) === 0 && is_callable( $def ) ) ) {
					return call_user_func( $def, $this );
				}
				return $def;
			}
			return false;
		}

		$attr = isset($this->atts[$att]) ? $this->atts[$att] : false;

		$allow_callable_prefix = is_string($attr) && strncmp($attr, 'wpdev_get_', strlen('wpdev_get_')) === 0 && is_callable($attr);
		$allow_callable_method = is_array($attr) && is_callable($attr);

		if (in_array($att, $allowed_callable, true) && ($allow_callable_prefix || $allow_callable_method || is_a($attr, \Closure::class))) {

			$attr = call_user_func($attr, $this);

		} // end if;

		if ($att === 'wrapper_classes' && isset($this->atts['wrapper_html_attr']['v-show'])) {

			$this->atts['wrapper_classes'] = $this->atts['wrapper_classes'] . ' wpdev-requires-other';

		} // end if;

		if ($att === 'type' && $this->atts[$att] === 'submit') {

			$this->atts['wrapper_classes'] = $this->atts['wrapper_classes'] . ' wpdev-submit-field';

		} // end if;

		if ($att === 'type' && $this->atts[$att] === 'tab-select') {

			$this->atts['wrapper_classes'] = $this->atts['wrapper_classes'] . ' wpdev-tab-field';

		} // end if;

		if ($att === 'wrapper_classes' && is_a($this->form, '\\WPDevFramework\\UI\\Form')) {

			$base_wrapper_classes = $this->form->field_wrapper_classes;
			$own_wrapper_classes  = (string) $this->atts['wrapper_classes'];
			if ('' !== trim($own_wrapper_classes) && preg_match('/(?:^|\s)(?:[a-z]{2}:)?wpdev-(?:w-|col-)/', $own_wrapper_classes)) {
				$base_wrapper_classes = trim((string) preg_replace('/\bwpdev-full\b/', '', $base_wrapper_classes));
			} // end if;

			return trim($base_wrapper_classes . ' ' . $own_wrapper_classes);

		} // end if;

		if ($att === 'classes' && is_a($this->form, '\\WPDevFramework\\UI\\Form')) {

			return $this->form->field_classes . ' ' . $this->atts['classes'];

		} // end if;

		if ($att === 'title' && $attr === false && isset($this->atts['name'])) {

			$attr = $this->atts['name'];

		} // end if;

		return $attr;

	} // end __get;

	/**
	 * Check whether an attribute is set.
	 *
	 * @since 2.13.1
	 *
	 * @param string $att Attribute name.
	 * @return bool
	 */
	public function __isset($att) {

		return isset($this->atts[$att]) && false !== $this->atts[$att] && null !== $this->atts[$att];

	} // end __isset;

	/**
	 * Returns the list of sanitization callbacks for each field type
	 *
	 * @since 2.0.0
	 * @return array
	 */
	protected function sanitization_rules() {

		$rules = array(
			'text'           => 'sanitize_text_field',
			'url'            => 'wpdev_sanitize_url',
			'header'         => '__return_null',
			'number'         => array($this, 'validate_number_field'),
			'wp_editor'      => array($this, 'validate_textarea_field'),
			'textarea'       => array($this, 'validate_textarea_field'),
			'checkbox'       => 'wpdev_string_to_bool',
			'toggle'         => 'wpdev_string_to_bool',
			'multi_checkbox' => false,
			'select2'        => false,
			'multiselect'    => false,
		);

		return apply_filters('wpdev_settings_fields_sanitization_rules', $rules);

	} // end sanitization_rules;

	/**
	 * Returns the value of the setting represented by this field.
	 *
	 * @since 2.0.0
	 * @return mixed
	 */
	public function get_value() {

		if ( null !== $this->value ) {
			if ( $this->value instanceof \Closure || ( is_object( $this->value ) && is_callable( $this->value ) ) ) {
				return call_user_func( $this->value, $this );
			}
			return $this->value;
		}

		return $this->__get( 'value' );

	} // end get_value;

	/**
	 * Sets the value of the settings represented by this field.
	 *
	 * This alone won't save the setting to the database. This method also invokes the
	 * sanitization callback, so we can be sure the data is ready for database insertion.
	 *
	 * @since 2.0.0
	 *
	 * @param mixed $value Value of the settings being represented by this field.
	 * @return WPDevFramework\UI\Field
	 */
	public function set_value($value) {

		if ( $value instanceof \Closure || ( is_object( $value ) && is_callable( $value ) ) ) {
			$value = call_user_func( $value, $this );
		} elseif ( is_string( $value ) && strncmp( $value, 'wpdev_get_', strlen( 'wpdev_get_' ) ) === 0 && is_callable( $value ) ) {
			$value = call_user_func( $value, $this );
		}

		$this->value = $value;

		if (!$this->raw) {

			$this->sanitize();

		} // end if;

		return $this;

	} // end set_value;

	/**
	 * Runs the value of the field through the sanitization callback.
	 *
	 * @since 2.0.0
	 * @return void
	 */
	public function sanitize() {

		if ( null === $this->value && isset( $this->atts['value'] ) ) {
			$val = $this->atts['value'];
			if ( $val instanceof \Closure || ( is_object( $val ) && is_callable( $val ) ) ) {
				$this->value = call_user_func( $val, $this );
			} elseif ( is_string( $val ) && strncmp( $val, 'wpdev_get_', strlen( 'wpdev_get_' ) ) === 0 && is_callable( $val ) ) {
				$this->value = call_user_func( $val, $this );
			} else {
				$this->value = $val;
			}
		} elseif ( $this->value instanceof \Closure || ( is_object( $this->value ) && is_callable( $this->value ) ) ) {
			$this->value = call_user_func( $this->value, $this );
		} elseif ( is_string( $this->value ) && strncmp( $this->value, 'wpdev_get_', strlen( 'wpdev_get_' ) ) === 0 && is_callable( $this->value ) ) {
			$this->value = call_user_func( $this->value, $this );
		}

		$custom_callback = null;
		if ( isset( $this->atts['save_callback'] ) && is_callable( $this->atts['save_callback'] ) ) {
			$custom_callback = $this->atts['save_callback'];
		} elseif ( isset( $this->atts['sanitize_callback'] ) && is_callable( $this->atts['sanitize_callback'] ) ) {
			$custom_callback = $this->atts['sanitize_callback'];
		}

		$this->value = apply_filters( 'wpdev_field_save_value', $this->value, $this->id, $this->atts );
		if ( ! empty( $this->id ) ) {
			$this->value = apply_filters( "wpdev_field_save_value_{$this->id}", $this->value, $this->atts );
		}

		if ( null !== $custom_callback ) {
			$this->value = call_user_func( $custom_callback, $this->value, $this->id, $this->atts );
		}

		$type = isset( $this->atts['type'] ) ? (string) $this->atts['type'] : 'text';

		if ( is_array( $this->value ) ) {
			$this->value = self::sanitize_recursive( $this->value, 'sanitize_text_field' );
			return;
		}

		if ( ( 'textarea' === $type || 'html' === $type || 'wp_editor' === $type ) && ! empty( $this->atts['allow_html'] ) ) {
			if ( function_exists( 'wp_kses_post' ) ) {
				$this->value = wp_kses_post( (string) $this->value );
			}
			return;
		}

		if ( ( class_exists( 'WPDevFramework\\Modules\\FieldBuilder\\Field_Type_Registry' ) || class_exists( 'WPDev\\Modules\\FieldBuilder\\Field_Type_Registry' ) )
			&& null !== \WPDevFramework\Modules\FieldBuilder\Field_Type_Registry::get( $type ) ) {

			$field_def = is_array( $this->atts ) ? $this->atts : array();

			if ( isset( $this->atts['min'] ) && false !== $this->atts['min'] && '' !== $this->atts['min'] ) {
				$field_def['min'] = $this->atts['min'];
			}

			if ( isset( $this->atts['max'] ) && false !== $this->atts['max'] && '' !== $this->atts['max'] ) {
				$field_def['max'] = $this->atts['max'];
			}

			$this->value = \WPDevFramework\Modules\FieldBuilder\Field_Type_Registry::sanitize(
				$type,
				$this->value,
				$field_def
			);

			return;

		} // end if;

		$rules = $this->sanitization_rules();

		$sanitize_method = isset( $rules[ $type ] ) ? $rules[ $type ] : $rules['text'];

		if ( $sanitize_method ) {

			$this->value = call_user_func( $sanitize_method, $this->value );

		} // end if;

		/**
		 * Legacy validation hook for unregistered field types.
		 *
		 * @since 2.6.0
		 *
		 * @param mixed $value The sanitized value.
		 * @param array $atts  Field attributes.
		 */
		$this->value = apply_filters( "wpdev_field_validate_{$type}", $this->value, $this->atts );

	} // end sanitize;

	/**
	 * Recursively sanitize arrays while preserving keys and nested structure.
	 *
	 * @param mixed           $value             Input data.
	 * @param callable|string $sanitize_callback Callback for scalar leaf nodes.
	 * @return mixed
	 */
	public static function sanitize_recursive( $value, $sanitize_callback = 'sanitize_text_field' ) {
		if ( ! is_array( $value ) ) {
			return is_callable( $sanitize_callback ) ? call_user_func( $sanitize_callback, $value ) : $value;
		}

		$out = array();
		foreach ( $value as $k => $v ) {
			$clean_key = is_string( $k ) && function_exists( 'sanitize_key' ) ? sanitize_key( $k ) : $k;
			$out[ $clean_key ] = self::sanitize_recursive( $v, $sanitize_callback );
		}

		return $out;
	}
 /**
  * Sanitization callback for fields of type number.
  *
  * Checks if the new value set is between the min and max boundaries.
  *
  * @since 2.0.0
  *
  * @param int|float $value Value of the settings being represented by this field.
  * @return int|float
  */
 protected function validate_number_field($value) {

		/**
		 * Check if the value respects the min/max values.
		 */
		if ($this->min && $value < $this->min) {

			return $this->min;

		} // end if;

		if ($this->max && $value > $this->max) {

			return $this->max;

		} // end if;

		return $value;

	} // end validate_number_field;

	/**
	 * Cleans the value submitted via a textarea or wp_editor field for database insertion.
	 *
	 * @since 2.0.0
	 *
	 * @param string $value Value of the settings being represented by this field.
	 * @return string
	 */
	protected function validate_textarea_field($value) {

		if ($this->allow_html) {

			if ( function_exists( 'current_user_can' ) && current_user_can( 'unfiltered_html' ) ) {
				return stripslashes( (string) $value );
			}

			if ( function_exists( 'wpdev_sanitize_embed_html' ) ) {
				return wpdev_sanitize_embed_html( $value );
			}

			if ( function_exists( 'wp_filter_post_kses' ) ) {
				return stripslashes( wp_filter_post_kses( addslashes( (string) $value ) ) );
			}

			return function_exists( 'wp_kses_post' ) ? wp_kses_post( $value ) : strip_tags( (string) $value );

		} // end if;

		if ( function_exists( 'wp_strip_all_tags' ) ) {
			return wp_strip_all_tags( stripslashes( (string) $value ) );
		}

		return strip_tags( stripslashes( (string) $value ) );

	} // end validate_textarea_field;

	/**
	 * Return HTML attributes for the field.
	 *
	 * @since 2.0.0
	 * @return string
	 */
	public function get_html_attributes() {

		if (is_callable($this->atts['html_attr'])) {

			// Pass $this so callables can hydrate per-row attrs (e.g. data-selected).
			$this->atts['html_attr'] = call_user_func($this->atts['html_attr'], $this);

		} // end if;

		$attributes = $this->atts['html_attr'];

		unset($this->atts['html_attr']['class']);

		if ( in_array( $this->type, array( 'toggle', 'checkbox' ), true ) && isset( $attributes['v-model'] ) ) {
			if ( isset( $attributes['true-value'] ) && (string) $attributes['true-value'] === '1' ) {
				$v_model = $attributes['v-model'];
				unset( $attributes['true-value'], $attributes['false-value'] );
				$attributes[':true-value']  = "({$v_model} === '1' || {$v_model} === 1) ? {$v_model} : true";
				$attributes[':false-value'] = 'false';
			}
		}

		if ($this->type === 'number') {

			if ($this->min !== false) {

				$attributes['min'] = $this->min;

			} // end if;

			if ($this->max !== false) {

				$attributes['max'] = $this->max;

			} // end if;

		} // end if;

		/*
		 * Adds money formatting and masking
		 */
		if ($this->money !== false) {

			$attributes['v-bind'] = 'money_settings';

		} // end if;

		return wpdev_array_to_html_attrs($attributes);

	} // end get_html_attributes;

	/**
	 * Return HTML attributes for the field.
	 *
	 * @since 2.0.0
	 * @return string
	 */
	public function get_wrapper_html_attributes() {

		$attributes = $this->atts['wrapper_html_attr'];

		unset($this->atts['wrapper_html_attr']['class']);

		return wpdev_array_to_html_attrs($attributes);

	} // end get_wrapper_html_attributes;

	/**
	 * Implements our on json_decode version of this object. Useful for use in vue.js
	 *
	 * @since 2.0.0
	 * @return array
	 */
	#[\ReturnTypeWillChange]
	public function jsonSerialize() {

		return $this->atts;

	} // end jsonSerialize;

} // end class Field;

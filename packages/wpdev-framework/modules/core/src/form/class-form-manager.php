<?php
/**
 * Gateway Manager
 *
 * Manages the registering and activation of gateways.
 *
 * @package WPDev
 * @subpackage Managers/Gateway
 * @since 2.0.0
 */

namespace WPDevFramework\Managers;

use WPDevFramework\Managers\Base_Manager;

// Exit if accessed directly
defined('ABSPATH') || exit;

/**
 * Handles the ajax form registering, rendering, and permissions checking.
 *
 * @since 2.0.0
 */
class Form_Manager extends Base_Manager {

	use \WPDevFramework\Traits\Singleton;

	/**
	 * Keeps the registered forms.
	 *
	 * @since 2.0.0
	 * @var array
	 */
	protected $registered_forms = array();

	/**
	 * Instantiate the necessary hooks.
	 *
	 * @since 2.0.0
	 * @return void
	 */
	public function init() {

		add_action('wpdev_ajax_wpdev_form_display', array($this, 'display_form'));

		add_action('wpdev_ajax_wpdev_form_handler', array($this, 'handle_form'));

		add_action('wpdev_register_forms', array($this, 'register_action_forms'));

		add_action('wpdev_page_load', 'add_wubox');
	} // end init;

	/**
	 * Displays the form unavailable message.
	 *
	 * This is returned when the form doesn't exist, or the
	 * logged user doesn't have the required permissions to see the form.
	 *
	 * @since 2.0.0
	 * @param \WP_Error|false $error Error message, if applicable.
	 * @return void
	 */
	public function display_form_unavailable($error = false) {

		$message = __('Form not available', 'wpdev');

		if (is_wp_error($error)) {

			$message = $error->get_error_message();

		} // end if;

		$safe_message = function_exists( 'wp_kses_post' ) ? wp_kses_post( (string) $message ) : esc_html( (string) $message );

		echo sprintf('
      <div class="wpdev-modal-form wpdev-h-full wpdev-inline wpdev-justify-center wpdev-surface-gray-200 wpdev-mar-0 wpdev-mar-t-0 wpdev--mb-3">
        <div>
          <span class="dashicons dashicons-warning wpdev-h-8 wpdev-w-8 wpdev-mar-x-auto wpdev-type-center wpdev-type-4xl wpdev-block"></span>
          <span class="wpdev-block wpdev-type-sm">%s</span>
        </div>
      </div>
    ', $safe_message);

		do_action('wpdev_form_scripts', false);

		die;

	} // end display_form_unavailable;

	/**
	 * Renders a registered form, when requested.
	 *
	 * @since 2.0.0
	 * @return void
	 */
	public function display_form() {

		$this->security_checks();

		$form = $this->get_form(wpdev_request('form'));

		echo sprintf(
			"<form class='wpdev_form wpdev-styling' id='%s' action='%s' method='post'>",
			esc_attr( (string) $form['id'] ),
			esc_url(
				$this->get_form_url(
					$form['id'],
					array(
						'action' => 'wpdev_form_handler',
					)
				)
			)
		);

		echo sprintf('
		<div v-cloak data-wpdev-app="%s" data-state="%s">
			<ul class="wpdev-pad-4 wpdev-surface-red-200 wpdev-mar-0 wpdev-list-none" v-if="errors.length">
				<li class="wpdev-mar-0 wpdev-pad-0" v-for="error in errors">{{ error.message }}</li>
			</ul>
		</div>', esc_attr( (string) $form['id'] . '_errors' ), esc_attr( (string) json_encode( array( 'errors' => array() ) ) ) );

		call_user_func($form['render']);

		echo '<input type="hidden" name="action" value="wpdev_form_handler">';

		wp_nonce_field('wpdev_form_' . $form['id']);

		echo '</form>';

		do_action('wpdev_form_scripts', $form);

		exit;

	} // end display_form;

	/**
	 * Handles the submission of a registered form.
	 *
	 * @since 2.0.0
	 * @return void
	 */
	public function handle_form() {

		$this->security_checks();

		$form = $this->get_form(wpdev_request('form'));

		if (!wp_verify_nonce(wpdev_request('_wpnonce'), 'wpdev_form_' . $form['id'])) {

			wp_send_json_error();

		} // end if;

		/**
		 * The handler is supposed to send a wp_json message back.
		 * However, if it returns a WP_Error object, we know
		 * something went wrong and that we should display the error message.
		 */
		$check = call_user_func($form['handler']);

		if (is_wp_error($check)) {

			$this->display_form_unavailable($check);

		} // end if;

		exit;

	} // end handle_form;

	/**
	 * Checks that the form exists and that the user has permission to see it.
	 *
	 * @since 2.0.0
	 * @return mixed
	 */
	public function security_checks() {
		/*
		 * We only want ajax requests.
		 */
		if ((empty($_SERVER['HTTP_X_REQUESTED_WITH']) || strtolower((string) $_SERVER['HTTP_X_REQUESTED_WITH']) !== 'xmlhttprequest')) {

			wp_die(0);

		} // end if;

		$form = $this->get_form(wpdev_request('form'));

		if (!$form) {

			return $this->display_form_unavailable();

		} // end if;

		if ( ! $this->user_can_form( $form ) ) {

			return $this->display_form_unavailable();

		} // end if;

	}  // end security_checks;

	/**
	 * Whether the current user may view or submit a registered form.
	 *
	 * Named access bindings win over the capability string.
	 *
	 * @since 2.13.1
	 *
	 * @param array<string, mixed> $form Form registration.
	 * @return bool
	 */
	protected function user_can_form( $form ) {

		if ( function_exists( 'wpdev_request_access_is_allowed' ) ) {
			return (bool) wpdev_request_access_is_allowed( $form );
		}

		$capability = isset( $form['capability'] ) ? (string) $form['capability'] : 'manage_network';

		if ( '' === $capability ) {
			return false;
		}

		if ( function_exists( 'wpdev_admin_capability_for' ) ) {
			$capability = wpdev_admin_capability_for( $capability );
		}

		return function_exists( 'current_user_can' ) && current_user_can( $capability );

	} // end user_can_form;

	/**
	 * Returns a list of all the registered gateways.
	 *
	 * @since 2.0.0
	 * @return array
	 */
	public function get_registered_forms() {

		return $this->registered_forms;

	} // end get_registered_forms;

	/**
	 * Checks if a form is already registered.
	 *
	 * @since 2.0.0
	 *
	 * @param string $id The id of the form.
	 * @return boolean
	 */
	public function is_form_registered($id) {

		return is_array($this->registered_forms) && isset($this->registered_forms[$id]);

	} // end is_form_registered;

	/**
	 * Returns a registered form.
	 *
	 * @since 2.0.0
	 *
	 * @param string $id The id of the form to return.
	 * @return array
	 */
	public function get_form($id) {

		return $this->is_form_registered($id) ? $this->registered_forms[$id] : false;

	} // end get_form;

	/**
	 * Registers a new Ajax Form.
	 *
	 * Ajax forms are forms that get loaded via an ajax call using thickbox (or rather our fork).
	 * This is useful for displaying inline edit forms that support Vue and our
	 * Form/Fields API.
	 *
	 * @since 2.0.0
	 *
	 * @param string $id Form id.
	 * @param array  $atts Form attributes, check wp_parse_atts call below.
	 * @return void
	 */
	public function register_form($id, $atts = array()) {

		$atts = wp_parse_args($atts, array(
			'id'         => $id,
			'form'       => '',
			'capability' => 'manage_network',
			'handler'    => '__return_false',
			'render'     => '__return_empty_string',
		));

		// Checks if gateway was already added
		if ($this->is_form_registered($id)) {

			return;

		} // end if;

		$this->registered_forms[$id] = $atts;

		return true;

	}  // end register_form;

	/**
	 * Returns the ajax URL for a given form.
	 *
	 * @since 2.0.0
	 *
	 * @param string $form_id The id of the form to return.
	 * @param array  $atts List of parameters, check wp_parse_args below.
	 * @return string
	 */
	public function get_form_url($form_id, $atts = array()) {

		$atts = wp_parse_args($atts, array(
			'form'   => $form_id,
			'action' => 'wpdev_form_display',
			'width'  => '400',
			'height' => '360',
		));

		return add_query_arg($atts, wpdev_ajax_url('init'));

	} // end get_form_url;

	/**
	 * Register the confirmation modal form to delete a customer.
	 *
	 * @since 2.0.0
	 */
	public function register_action_forms() {

		$model = wpdev_request('model');

		/**
		 * Capability required to open/submit the built-in delete_modal.
		 *
		 * Default is manage_network (translated to manage_options on single-site).
		 * Host plugins should filter this to a domain capability or pass `access`.
		 *
		 * @since 2.x
		 * @param string $capability Default manage_network.
		 * @param string $model      Model slug from the request (may be empty).
		 */
		$capability = apply_filters(
			'wpdev_delete_modal_capability',
			'manage_network',
			$model
		);

		wpdev_register_form('delete_modal', array(
			'render'     => array($this, 'render_model_delete_form'),
			'handler'    => array($this, 'handle_model_delete_form'),
			'capability' => $capability,
		));

		/**
		 * Capability required to open/submit the built-in bulk_actions.
		 *
		 * Default is manage_network (translated to manage_options on single-site).
		 * Host plugins should filter this to a domain capability or register bulk_actions early.
		 *
		 * @since 2.x
		 * @param string $capability Default manage_network.
		 * @param string $model      Model slug from the request (may be empty).
		 */
		$bulk_capability = apply_filters(
			'wpdev_bulk_actions_capability',
			'manage_network',
			$model
		);

		wpdev_register_form('bulk_actions', array(
			'render'     => array($this, 'render_bulk_action_form'),
			'handler'    => array($this, 'handle_bulk_action_form'),
			'capability' => $bulk_capability,
		));

		wpdev_register_form('wpdev_quick_add_term', array(
			'render'     => array($this, 'render_quick_add_term_form'),
			'handler'    => array($this, 'handle_quick_add_term_form'),
			'capability' => 'edit_posts',
		));

		add_action('wpdev_handle_bulk_action_form', array($this, 'default_bulk_action_handler'), 100, 3);

	} // end register_action_forms;

	/**
	 * Renders the deletion confirmation form.
	 *
	 * @since 2.0.0
	 * @return void
	 */
	public function render_model_delete_form() {

		$model = wpdev_request('model');

		$id = wpdev_request('id');

		$meta_key = false;

		if ($model) {
			/*
			 * Handle metadata elements passed as model
			 */
			if (strpos((string) $model, '_meta_') !== false) {

				$elements = explode('_meta_', (string) $model);

				$model = $elements[0];

				$meta_key = $elements[1];

			} // end if;

			try {

				$object = call_user_func("wpdev_get_{$model}", $id);

			} catch (\Throwable $exception) {

				// No need to do anything, but cool to stop fatal errors.

			} // end try;

			$object = apply_filters("wpdev_delete_form_get_object_{$model}", $object, $id, $model);

			if (!$object) {

				$this->display_form_unavailable(new \WP_Error('not-found', __('Object not found.', 'wpdev')));

				return;

			} // end if;

			$fields = apply_filters(
				"wpdev_form_fields_delete_{$model}_modal",
				array(
					'confirm'       => array(
						'type'      => 'toggle',
						'title'     => __('Confirm Deletion', 'wpdev'),
						'desc'      => __('This action can not be undone.', 'wpdev'),
						'html_attr' => array(
							'v-model' => 'confirmed',
						),
					),
					'submit_button' => array(
						'type'            => 'submit',
						'title'           => __('Delete', 'wpdev'),
						'placeholder'     => __('Delete', 'wpdev'),
						'value'           => 'save',
						'classes'         => 'button button-primary wpdev-full',
						'wrapper_classes' => 'wpdev-items-end',
						'html_attr'       => array(
							'v-bind:disabled' => '!confirmed',
						),
					),
					'id'            => array(
						'type'  => 'hidden',
						'value' => $object->get_id(),
					),
					'meta_key'      => array(
						'type'  => 'hidden',
						'value' => $meta_key,
					),
					'redirect_to'   => array(
						'type'  => 'hidden',
						'value' => wpdev_request('redirect_to'),
					),
					'model'         => array(
						'type'  => 'hidden',
						'value' => $model,
					),
				),
				$object
			);

			$form_attributes = apply_filters("wpdev_form_attributes_delete_{$model}_modal", array(
				'title'                 => 'Delete',
				'views'                 => 'admin-pages/fields',
				'classes'               => 'wpdev-modal-form wpdev-widget-list wpdev-striped wpdev-mar-0 wpdev-mar-t-0',
				'field_wrapper_classes' => 'wpdev-full wpdev-box-border wpdev-items-center wpdev-row wpdev-justify-between wpdev-pad-4 wpdev-mar-0 wpdev-border-t wpdev-border-l-0 wpdev-border-r-0 wpdev-border-b-0 wpdev-border-gray-300 wpdev-border-solid',
				'html_attr'             => array(
					'data-wpdev-app' => 'true',
					'data-state'  => json_encode(array(
						'confirmed' => false,
					)),
				),
			));

			$form = new \WPDevFramework\UI\Form('total-actions', $fields, $form_attributes);

			do_action("wpdev_before_render_delete_{$model}_modal", $form);

			$form->render();

		} // end if;

	} // end render_model_delete_form;

	/**
	 * Handles the deletion of customer.
	 *
	 * @since 2.0.0
	 * @return void
	 */
	public function handle_model_delete_form() {

		global $wpdb;

		$model = wpdev_request('model');

		$id = wpdev_request('id');

		$meta_key = wpdev_request('meta_key');

		$redirect_to = wpdev_request('redirect_to', wp_get_referer());

		$plural_name = str_replace('_', '-', (string) $model) . 's';

		if ($model) {
			/*
			 * Handle meta key deletion
			 */
			if ($meta_key) {

				$status = delete_metadata('wpdev_membership', wpdev_request('id'), 'pending_site');

				$data_json_success = array(
					'redirect_url' => add_query_arg('deleted', 1, $redirect_to),
				);

				wp_send_json_success($data_json_success);

				exit;

			} // end if;

			try {

				$object = call_user_func("wpdev_get_{$model}", $id);

			} catch (\Throwable $exception) {

				// No need to do anything, but cool to stop fatal errors.

			} // end try;

			$object = apply_filters("wpdev_delete_form_get_object_{$model}", $object, $id, $model);

			if (!$object) {

				wp_send_json_error(new \WP_Error('not-found', __('Object not found.', 'wpdev')));

			} // end if;

			/*
			 * Handle objects (default state)
			 */
			do_action("wpdev_before_delete_{$model}_modal", $object);

			$saved = $object->delete();

			if (is_wp_error($saved)) {

				wp_send_json_error($saved);

			} // end if;

			do_action("wpdev_after_delete_{$model}_modal", $object);

			$data_json_success = apply_filters("wpdev_data_json_success_delete_{$model}_modal", array(
				'redirect_url' => wpdev_network_admin_url("wpdev-{$plural_name}", array('deleted' => 1))
			));

			wp_send_json_success($data_json_success);

		} else {

			wp_send_json_error(new \WP_Error('model-not-found', __('Something went wrong.', 'wpdev')));

		} // end if;

	} // end handle_model_delete_form;

	/**
	 * Renders the deletion confirmation form.
	 *
	 * @since 2.0.0
	 * @return void
	 */
	public function render_bulk_action_form() {

		$action = wpdev_request('bulk_action');

		$model = wpdev_request('model');

		$fields = apply_filters("wpdev_bulk_actions_{$model}_{$action}", array(
			'confirm'       => array(
				'type'      => 'toggle',
				'title'     => __('Confirm Action', 'wpdev'),
				'desc'      => __('Review this action carefully.', 'wpdev'),
				'html_attr' => array(
					'v-model' => 'confirmed',
				),
			),
			'submit_button' => array(
				'type'            => 'submit',
				'title'           => wpdev_slug_to_name($action),
				'placeholder'     => wpdev_slug_to_name($action),
				'value'           => 'save',
				'classes'         => 'button button-primary wpdev-full',
				'wrapper_classes' => 'wpdev-items-end',
				'html_attr'       => array(
					'v-bind:disabled' => '!confirmed',
				),
			),
			'model'         => array(
				'type'  => 'hidden',
				'value' => $model,
			),
			'bulk_action'   => array(
				'type'  => 'hidden',
				'value' => wpdev_request('bulk_action'),
			),
			'ids'           => array(
				'type'  => 'hidden',
				'value' => is_array(wpdev_request('bulk-delete')) ? implode(',', wpdev_request('bulk-delete')) : (string) wpdev_request('bulk-delete', ''),
			),
		));

		$form_attributes = apply_filters("wpdev_bulk_actions_{$action}_form", array(
			'views'                 => 'admin-pages/fields',
			'classes'               => 'wpdev-modal-form wpdev-widget-list wpdev-striped wpdev-mar-0 wpdev-mar-t-0',
			'field_wrapper_classes' => 'wpdev-full wpdev-box-border wpdev-items-center wpdev-row wpdev-justify-between wpdev-pad-4 wpdev-mar-0 wpdev-border-t wpdev-border-l-0 wpdev-border-r-0 wpdev-border-b-0 wpdev-border-gray-300 wpdev-border-solid',
			'html_attr'             => array(
				'data-wpdev-app' => 'true',
				'data-state'  => json_encode(array(
					'confirmed' => false,
				)),
			),
		));

		$form = new \WPDevFramework\UI\Form('total-actions', $fields, $form_attributes);

		$form->render();

	} // end render_bulk_action_form;

	/**
	 * Handles the deletion of customer.
	 *
	 * @since 2.0.0
	 * @return void
	 */
	public function handle_bulk_action_form() {

		global $wpdb;

		$action = wpdev_request('bulk_action');

		$model = wpdev_request('model');

		$ids = explode(',', (string) wpdev_request('ids', ''));

		do_action("wpdev_handle_bulk_action_form_{$model}_{$action}", $action, $model, $ids);

		do_action('wpdev_handle_bulk_action_form', $action, $model, $ids);

	} // end handle_bulk_action_form;

	/**
	 * Default handler for bulk actions.
	 *
	 * @since 2.0.0
	 *
	 * @param string $action The action.
	 * @param string $model The model.
	 * @param array  $ids The ids list.
	 * @return void
	 */
	public function default_bulk_action_handler($action, $model, $ids) {

		if ( class_exists( 'WPDev\\Modules\\TableBuilder\\Bulk_Action_Pipeline' ) ) {
			$status = \WPDevFramework\Modules\TableBuilder\Bulk_Action_Pipeline::process( $action, $model, $ids );
		} else {
			$status = \WPDevFramework\List_Tables\Base_List_Table::process_bulk_action();
		}

		if (is_wp_error($status)) {

			wp_send_json_error($status);

		} // end if;

		wp_send_json_success(array(
			'redirect_url' => add_query_arg($action, count($ids), wpdev_get_current_url()),
		));

	} // end default_bulk_action_handler;

	/**
	 * Renders the generic taxonomy quick-add modal form.
	 *
	 * @since 2.14.0
	 * @return void
	 */
	public function render_quick_add_term_form() {

		$taxonomy = sanitize_key( (string) wpdev_request( 'taxonomy', '' ) );
		$field_id = sanitize_key( (string) wpdev_request( 'field_id', '' ) );
		$tax_obj  = ! empty( $taxonomy ) ? get_taxonomy( $taxonomy ) : null;

		$cap = ( $tax_obj && ! empty( $tax_obj->cap->edit_terms ) ) ? $tax_obj->cap->edit_terms : 'manage_categories';
		if ( function_exists( 'wpdev_admin_capability_for' ) ) {
			$cap = wpdev_admin_capability_for( $cap );
		}
		if ( ! current_user_can( $cap ) ) {
			$this->display_form_unavailable();
			return;
		}

		$label = $tax_obj ? $tax_obj->labels->singular_name : __( 'Item', 'wpdev' );

		$fields = array(
			'term_taxonomy' => array(
				'type'  => 'hidden',
				'value' => $taxonomy,
			),
			'term_field_id' => array(
				'type'  => 'hidden',
				'value' => $field_id,
			),
			'term_name'     => array(
				'type'        => 'text',
				'title'       => sprintf( __( '%s Name', 'wpdev' ), $label ),
				'placeholder' => sprintf( __( 'Enter %s name...', 'wpdev' ), strtolower( $label ) ),
				'required'    => true,
			),
			'submit_button' => array(
				'type'            => 'submit',
				'title'           => sprintf( __( 'Add %s', 'wpdev' ), $label ),
				'placeholder'     => sprintf( __( 'Add %s', 'wpdev' ), $label ),
				'value'           => 'submit',
				'classes'         => 'button button-primary wpdev-full',
				'wrapper_classes' => 'wpdev-items-end',
			),
		);

		$form = new \WPDevFramework\UI\Form(
			'wpdev_quick_add_term',
			$fields,
			array(
				'views'   => 'admin-pages/fields',
				'classes' => 'wpdev-modal-form wpdev-widget-list wpdev-striped wpdev-mar-0 wpdev-mar-t-0',
			)
		);

		$form->render();

	} // end render_quick_add_term_form;

	/**
	 * Handles submission of the generic taxonomy quick-add modal form.
	 *
	 * @since 2.14.0
	 * @return void
	 */
	public function handle_quick_add_term_form() {

		$taxonomy = sanitize_key( (string) wpdev_request( 'term_taxonomy', wpdev_request( 'taxonomy', '' ) ) );
		$field_id = sanitize_key( (string) wpdev_request( 'term_field_id', wpdev_request( 'field_id', '' ) ) );
		$tax_obj  = ! empty( $taxonomy ) ? get_taxonomy( $taxonomy ) : null;

		if ( ! $tax_obj ) {
			wp_send_json_error( array(
				array( 'message' => __( 'Invalid taxonomy specified.', 'wpdev' ) ),
			) );
		}

		$cap = ! empty( $tax_obj->cap->edit_terms ) ? $tax_obj->cap->edit_terms : 'manage_categories';
		if ( function_exists( 'wpdev_admin_capability_for' ) ) {
			$cap = wpdev_admin_capability_for( $cap );
		}
		if ( ! current_user_can( $cap ) ) {
			wp_send_json_error( array(
				array( 'message' => __( 'You do not have permission to add terms.', 'wpdev' ) ),
			), 403 );
		}

		$name = sanitize_text_field( wp_unslash( (string) wpdev_request( 'term_name', '' ) ) );
		if ( '' === $name ) {
			wp_send_json_error( array(
				array( 'message' => __( 'Please enter a name.', 'wpdev' ) ),
			) );
		}

		$inserted = wp_insert_term( $name, $taxonomy );
		if ( is_wp_error( $inserted ) ) {
			wp_send_json_error( array(
				array( 'message' => $inserted->get_error_message() ),
			) );
		}

		$term_id = (int) $inserted['term_id'];

		wp_send_json_success( array(
			'send' => array(
				'scope'         => 'wpdevQuickAddTerm',
				'function_name' => 'onTermCreated',
				'data'          => array(
					'term_id'   => $term_id,
					'term_name' => $name,
					'taxonomy'  => $taxonomy,
					'field_id'  => $field_id,
				),
			),
		) );

	} // end handle_quick_add_term_form;

} // end class Form_Manager;

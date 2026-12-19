<?php
/**
 * Selectize templates view.
 *
 * @since 2.0.0
 */
?>
<!-- WP User Template -->
<script type="text/html" id="wpdev-template-user">

  <div class="wpdev-p-4 wpdev-block wpdev-flex wpdev-items-center">

    <div>

      {{ typeof avatar !== 'undefined' ? avatar : '' }}

    </div>

    <div>

      <span class="wpdev-block">{{ _.escape(String(typeof display_name !== 'undefined' && display_name !== null ? display_name : '')) }} (#{{ _.escape(String(typeof ID !== 'undefined' && ID !== null ? ID : '')) }})</span>

      <small>{{ _.escape(String(typeof user_email !== 'undefined' && user_email !== null ? user_email : '<?php echo esc_js(__('Undefined', 'wpdev')); ?>')) }}</small>

    </div>

  </div>

</script>
<!-- /WP User Template -->

<!-- Customer Template -->
<script type="text/html" id="wpdev-template-customer">

  <div class="wpdev-p-4 wpdev-block wpdev-flex wpdev-items-center">

    <div>

      {{ typeof avatar !== 'undefined' ? avatar : '' }}

    </div>

    <div>

      <span class="wpdev-block">{{ _.escape(String(typeof display_name !== 'undefined' && display_name !== null ? display_name : '')) }} (#{{ _.escape(String(typeof id !== 'undefined' && id !== null ? id : '')) }})</span>

      <small>{{ _.escape(String(typeof user_email !== 'undefined' && user_email !== null ? user_email : '<?php echo esc_js(__('Undefined', 'wpdev')); ?>')) }}</small>

    </div>

  </div>

</script>
<!-- /Customer Template -->

<!-- Membership Template -->
<script type="text/html" id="wpdev-template-membership">

  <div class="wpdev-p-4 wpdev-block wpdev-flex wpdev-items-center">

    <div>

      {{ typeof customer.avatar !== 'undefined' ? customer.avatar : '' }}

    </div>

    <div>

      <span class="wpdev-block">{{ _.escape(String(typeof reference_code !== 'undefined' && reference_code !== null ? reference_code : '')) }} (#{{ _.escape(String(typeof id !== 'undefined' && id !== null ? id : '')) }})</span>

      <small>Customer: {{ _.escape(String(typeof customer !== 'undefined' && customer && customer.display_name ? customer.display_name : '')) }}</small><br>

      <small>{{ _.escape(String(typeof formatted_price !== 'undefined' && formatted_price !== null ? formatted_price : '')) }}</small>

    </div>

  </div>

</script>
<!-- /Membership Template -->

<!-- Site Template -->
<script type="text/html" id="wpdev-template-site">

  <div class="wpdev-p-4 wpdev-block wpdev-flex wpdev-items-center">

    <div>

      {{ typeof image !== 'undefined' ? image : '' }}

    </div>

    <div>

      <span class="wpdev-block">{{ _.escape(String(typeof title !== 'undefined' && title !== null ? title : '')) }}</span>

      <small>{{ _.escape(String(typeof siteurl !== 'undefined' && siteurl !== null ? siteurl : '')) }}</small><br>

    </div>

  </div>

</script>
<!-- /Site Template -->

<!-- Setting Template -->
<script type="text/html" id="wpdev-template-setting">

  <div class="wpdev-p-4 wpdev-block wpdev-flex wpdev-items-center">

    <div>

      <span class="wpdev-block">{{ _.escape(String(typeof title !== 'undefined' && title !== null ? title : '')) }}</span>

      <small>{{ _.escape(String(typeof section_title !== 'undefined' && section_title !== null ? section_title : '')) }}</small><br>

      <small>{{ _.escape(String(typeof desc !== 'undefined' && desc !== null ? desc : '')) }}</small>

    </div>

  </div>

</script>
<!-- /Setting Template -->

<!-- Product Template -->
<script type="text/html" id="wpdev-template-product">

  <div class="wpdev-p-4 wpdev-block wpdev-flex wpdev-items-center">

    <div>

      {{ typeof image !== 'undefined' ? image : '' }}

    </div>

    <div>

      <span class="wpdev-block">{{ _.escape(String(typeof name !== 'undefined' ? name : (typeof post_title !== 'undefined' ? post_title : ''))) }}{{ _.escape(String((typeof ID !== 'undefined' && ID) ? ' (#' + ID + ')' : ((typeof id !== 'undefined' && id) ? ' (#' + id + ')' : ''))) }}{{ _.escape(String(typeof type !== 'undefined' && type ? ' (' + type + ')' : '')) }}</span>

      <small>{{ _.escape(String(typeof formatted_price !== 'undefined' && formatted_price !== null ? formatted_price : '')) }}</small>

    </div>

  </div>

</script>
<!-- /Product Template -->

<!-- Plan Template -->
<script type="text/html" id="wpdev-template-plan">

  <div class="wpdev-p-4 wpdev-block wpdev-flex wpdev-items-center">

    <div>

      {{ typeof image !== 'undefined' ? image : '' }}

    </div>

    <div>

      <span class="wpdev-block">{{ _.escape(String(typeof name !== 'undefined' ? name : (typeof post_title !== 'undefined' ? post_title : ''))) }}{{ _.escape(String((typeof ID !== 'undefined' && ID) ? ' (#' + ID + ')' : ((typeof id !== 'undefined' && id) ? ' (#' + id + ')' : ''))) }}{{ _.escape(String(typeof type !== 'undefined' && type ? ' (' + type + ')' : '')) }}</span>

      <small>{{ _.escape(String(typeof formatted_price !== 'undefined' && formatted_price !== null ? formatted_price : '')) }}</small>

    </div>

  </div>

</script>
<!-- /Plan Template -->

<!-- Jumper Link Template -->
<script type="text/html" id="wpdev-template-jumper-link">

  <div class="wpdev-p-4 wpdev-block wpdev-flex wpdev-items-center">

    <div>

      <span class="wpdev-block">{{ _.escape(String(typeof text !== 'undefined' && text !== null ? text : '')) }}</span>

      <small><?php _e('Network Admin', 'wpdev'); ?> &rarr; {{ _.escape(String(typeof group !== 'undefined' && group !== null ? group : '')) }}</small>

    </div>

  </div>

</script>
<!-- /Jumper Link Template -->

<!-- Jumper Command Template -->
<script type="text/html" id="wpdev-template-jumper-command">

  <div class="wpdev-p-4 wpdev-block wpdev-flex wpdev-items-center">

    <div>

      <span class="wpdev-block">{{ _.escape(String(typeof title !== 'undefined' && title !== null ? title : '')) }}</span>

      <small>{{ _.escape(String(typeof group_label !== 'undefined' && group_label !== null ? group_label : '')) }}</small>

    </div>

  </div>

</script>
<!-- /Jumper Command Template -->

<!-- Discount Code Template -->
<script type="text/html" id="wpdev-template-discount_code">

  <div class="wpdev-p-4 wpdev-block wpdev-flex wpdev-items-center">

    <div>

      <span class="wpdev-block">{{ _.escape(String(typeof code !== 'undefined' && code !== null ? code : '')) }} (#{{ _.escape(String(typeof id !== 'undefined' && id !== null ? id : '')) }})</span>

      <small>{{ _.escape(String(typeof discount_description !== 'undefined' && discount_description !== null ? discount_description : '')) }}</small>

    </div>

  </div>

</script>
<!-- /Discount Code Template -->

<!-- Domain Template -->
<script type="text/html" id="wpdev-template-domain">

  <div class="wpdev-p-4 wpdev-block wpdev-flex wpdev-items-center">

    <div>

      <span class="wpdev-block">{{ _.escape(String(typeof domain !== 'undefined' && domain !== null ? domain : '')) }}</span>

      <small><?php _e('Mapped Domain', 'wpdev'); ?></small>

    </div>

  </div>

</script>
<!-- /Domain Template -->

<!-- Webhook Template -->
<script type="text/html" id="wpdev-template-webhook">

  <div class="wpdev-p-4 wpdev-block wpdev-flex wpdev-items-center">

    <div>

      <span class="wpdev-block">{{ _.escape(String(typeof name !== 'undefined' && name !== null ? name : '')) }}</span>

      <small>{{ _.escape(String(typeof webhook_url !== 'undefined' && webhook_url !== null ? webhook_url : '')) }}</small>

    </div>

  </div>

</script>
<!-- /Webhook Template -->

<!-- Broadcast Template -->
<script type="text/html" id="wpdev-template-broadcast">

  <div class="wpdev-p-4 wpdev-block wpdev-flex wpdev-items-center">

    <div>

      <span class="wpdev-block">{{ _.escape(String(typeof title !== 'undefined' && title !== null ? title : '')) }}</span>

    </div>

  </div>

</script>
<!-- /Broadcast Template -->

<!-- Checkout Form Template -->
<script type="text/html" id="wpdev-template-checkout_form">

  <div class="wpdev-p-4 wpdev-block wpdev-flex wpdev-items-center">

    <div>

      <span class="wpdev-block">{{ _.escape(String(typeof name !== 'undefined' && name !== null ? name : '')) }}</span>

      <small>{{ _.escape(String(typeof slug !== 'undefined' && slug !== null ? slug : '')) }}</small>

    </div>

  </div>

</script>
<!-- /Checkout Form Template -->

<!-- Page Template -->
<script type="text/html" id="wpdev-template-page">

  <div class="wpdev-p-4 wpdev-block wpdev-flex wpdev-items-center">

    <div>

      <span class="wpdev-block">{{ _.escape(String(typeof post_title !== 'undefined' && post_title !== null ? post_title : '')) }} (#{{ _.escape(String(typeof ID !== 'undefined' && ID !== null ? ID : '')) }})</span>

      <small>/{{ _.escape(String(typeof post_name !== 'undefined' && post_name !== null ? post_name : '')) }} - {{ _.escape(String(typeof post_status === 'string' && post_status.length ? post_status.charAt(0).toUpperCase() + post_status.slice(1) : '')) }}</small>

    </div>

  </div>

</script>
<!-- /Page Template -->

<!-- Default Template -->
<script type="text/html" id="wpdev-template-default">

  <div class="wpdev-p-4 wpdev-block wpdev-flex wpdev-items-center">

    <div v-if="avatar">

      {{ avatar }}

    </div>

    <div>

      <span class="wpdev-block">{{ _.escape(String(label ?? id ?? '')) }} (#{{ _.escape(String(id ?? '')) }})</span>

      <small>{{ _.escape(String(description ?? id ?? '')) }}</small>

    </div>

  </div>

</script>
<!-- /Default Template -->

<!-- Nothing Found Template -->
<script type="text/html" id="wpdev-template-none">

  <div class="wpdev-p-4 wpdev-block wpdev-flex wpdev-items-center">

    <?php _e('Nothing Found...', 'wpdev'); ?>

  </div>

</script>
<!-- /Nothing Found Template -->

<?php

  /**
   * Allow plugin developers to add more selectize templates.
   *
   * @since 2.0.0
   *
   */
  do_action('wpdev_selectize_templates');

?>

<?php
/**
 * Text field view.
 *
 * @since 2.0.0
 */
?>
<div class="wpdev-mar-y-6">

  <div class="wpdev-row">

    <div class="wpdev-w-1/3">

      <label for="<?php echo esc_attr($field->id); ?>">

        <?php echo $field->title; ?>

      </label>

    </div>

    <div class="wpdev-w-2/3">

      <input <?php echo $field->html_attr ? $field->get_html_attributes() : ''; ?>  <?php echo $field->disabled ? 'disabled="disabled"' : ''; ?> name="<?php echo esc_attr($field->id); ?>" type="<?php echo esc_attr($field->type); ?>" id="<?php echo esc_attr($field->id); ?>" class="regular-text" value="<?php echo esc_attr((string) wpdev_get_setting($field->id)); ?>" placeholder="<?php echo $field->placeholder ? esc_attr((string) $field->placeholder) : ''; ?>">

      <?php if (isset($field->append) && !empty($field->append)) : ?>

        <?php echo $field->append; ?>

      <?php endif; ?>

      <?php if ($field->desc) : ?>

        <p class="description" id="<?php echo esc_attr($field->id); ?>-desc">

          <?php echo $field->desc; ?>

        </p>

      <?php endif; ?>

    </div>

  </div>

  <?php // if (isset($field['tooltip'])) {echo wpdev_Util::tooltip($field['tooltip']);} ?>

</div>

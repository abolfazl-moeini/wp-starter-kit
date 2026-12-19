<?php
/**
 * Select2 field view.
 *
 * @since 2.0.0
 */
?>
<?php

$setting = wpdev_get_setting($field_slug);

$setting = is_array($setting) ? $setting : array();

$placeholder = isset($field['placeholder']) ? $field['placeholder'] : '';

// wpdev_Scripts()->enqueue_select2();

?>

<tr>
  <th scope="row"><label for="<?php echo esc_attr($field_slug); ?>"><?php echo esc_html((string) $field['title']); ?></label> <?php echo wpdev_Util::tooltip($field['tooltip']); ?> </th>
  <td>

    <select data-width="350px" multiple="multiple" placeholder="<?php echo esc_attr((string) $placeholder); ?>"  class="wpdev-select" name="<?php echo esc_attr($field_slug); ?>[]" id="<?php echo esc_attr($field_slug); ?>">

      <?php foreach ($field['options'] as $value => $option) : ?>
      <option <?php selected(in_array($value, $setting)); ?> value="<?php echo esc_attr((string) $value); ?>"><?php echo esc_html((string) $option); ?></option>
      <?php endforeach; ?>

    </select>

    <?php if (!empty($field['desc'])) : ?>
    <p class="description" id="<?php echo esc_attr($field_slug); ?>-desc">
      <?php echo $field['desc']; ?>
    </p>
    <?php endif; ?>

  </td>
</tr>

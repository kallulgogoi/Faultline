import React, { useState } from 'react';
import { Button, Stack, Strong, Text } from '@forge/react';

interface ExpandableTextProps {
  readonly label?: string;
  readonly text: string;
  readonly maxLength?: number;
}

export function ExpandableText({
  label,
  text,
  maxLength = 140,
}: ExpandableTextProps): React.ReactElement {
  const [expanded, setExpanded] = useState(false);
  const needsTruncation = text.length > maxLength;
  const shown =
    expanded || !needsTruncation
      ? text
      : `${text.slice(0, maxLength).trimEnd()}...`;

  return (
    <Stack space="space.025">
      <Text>
        {label ? <Strong>{label} </Strong> : null}
        {shown}
      </Text>
      {needsTruncation && (
        <Button
          appearance="subtle"
          spacing="compact"
          onClick={() => setExpanded((prev) => !prev)}
        >
          {expanded ? 'Show less' : 'Read more'}
        </Button>
      )}
    </Stack>
  );
}

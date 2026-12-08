'use client';

/**
 * G-1002 — interactive controls for notification rules admin.
 */
import { useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import { Loader2, Plus, Trash2 } from 'lucide-react';

import {
  Button,
  Checkbox,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
  Label,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Switch,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@proctira/ui/components';
import { ConfirmActionDialog } from '@/components/shared/confirm-action-dialog';
import {
  createNotificationRuleAction,
  deleteNotificationRuleAction,
  toggleNotificationRuleAction,
  type NotificationRulesActionState,
} from '@/app/(dashboard)/admin/notification-rules-actions';
import type {
  NotificationChannel,
  NotificationRule,
  NotificationRuleEvent,
  NotificationTemplate,
} from '@/lib/api/notifications-rules.server';

const EVENTS: NotificationRuleEvent[] = ['create', 'update', 'delete', 'threshold', 'schedule'];
const CHANNELS: NotificationChannel[] = ['email', 'in_app', 'push', 'webhook', 'sms'];

function FieldError({ id, message }: { id: string; message?: string }) {
  if (!message) return null;
  return (
    <p id={id} className="text-xs text-destructive" data-testid={id}>
      {message}
    </p>
  );
}

function Feedback({ state }: { state: NotificationRulesActionState | null }) {
  if (!state || state.status === 'idle') return null;
  return (
    <p
      role={state.status === 'error' ? 'alert' : 'status'}
      className={state.status === 'error' ? 'text-sm text-destructive' : 'text-sm text-emerald-700'}
    >
      {state.message}
    </p>
  );
}

export function CreateNotificationRuleDialog({ templates }: { templates: NotificationTemplate[] }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [pending, startTransition] = useTransition();
  const [feedback, setFeedback] = useState<NotificationRulesActionState | null>(null);
  const [name, setName] = useState('');
  const [entityType, setEntityType] = useState('student');
  const [event, setEvent] = useState<NotificationRuleEvent>('create');
  const [templateId, setTemplateId] = useState(templates[0]?.id ?? '');
  const [channels, setChannels] = useState<NotificationChannel[]>(
    templates[0] ? [templates[0].channel] : [],
  );
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  // PRC-L257: a template renders for exactly one channel, so a rule may only deliver on
  // the selected template's channel (the server rejects any other channel).
  const templateChannel = templates.find((t) => t.id === templateId)?.channel ?? null;
  const toggleChannel = (channel: NotificationChannel, checked: boolean) => {
    setChannels((prev) => (checked ? [...prev, channel] : prev.filter((c) => c !== channel)));
  };
  const selectTemplate = (id: string) => {
    setTemplateId(id);
    const channel = templates.find((t) => t.id === id)?.channel;
    setChannels(channel ? [channel] : []);
  };
  const reset = () => {
    setName('');
    setEntityType('student');
    setEvent('create');
    setTemplateId(templates[0]?.id ?? '');
    setChannels(templates[0] ? [templates[0].channel] : []);
    setFieldErrors({});
    setFeedback(null);
  };
  const validate = (): Record<string, string> => {
    const errors: Record<string, string> = {};
    if (!name.trim()) errors['name'] = 'Name is required';
    if (!entityType.trim()) errors['entityType'] = 'Entity type is required';
    if (!templateChannel) errors['templateId'] = 'Choose a template';
    if (channels.length === 0) errors['channels'] = 'Select at least one channel';
    else if (templateChannel && channels.some((c) => c !== templateChannel)) {
      errors['channels'] =
        `The selected template delivers on ${templateChannel.replace('_', ' ')} only`;
    }
    return errors;
  };
  const handleCreate = () => {
    const errors = validate();
    setFieldErrors(errors);
    if (Object.keys(errors).length > 0) return;
    startTransition(async () => {
      const result = await createNotificationRuleAction({
        name,
        entityType,
        event,
        templateId,
        channels,
        isActive: true,
      });
      setFeedback(result);
      if (result.fieldErrors) setFieldErrors(result.fieldErrors);
      if (result.status === 'success') {
        setOpen(false);
        reset();
        router.refresh();
      }
    });
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) reset();
      }}
    >
      <Button
        type="button"
        onClick={() => setOpen(true)}
        className="min-h-[44px]"
        data-testid="create-notification-rule"
      >
        <Plus className="me-1.5 h-4 w-4" aria-hidden="true" />
        New rule
      </Button>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>Create notification rule</DialogTitle>
          <DialogDescription>
            Rules fire when an entity event matches. Emergency comms bypass quiet hours.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-4">
          <div className="space-y-2">
            <Label htmlFor="rule-name">Name</Label>
            <Input
              id="rule-name"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="Student enrollment alert"
              data-testid="rule-name-input"
              aria-invalid={fieldErrors['name'] ? true : undefined}
              aria-describedby={fieldErrors['name'] ? 'rule-name-error' : undefined}
            />
            <FieldError id="rule-name-error" message={fieldErrors['name']} />
          </div>
          <div className="space-y-2">
            <Label htmlFor="rule-entity">Entity type</Label>
            <Input
              id="rule-entity"
              value={entityType}
              onChange={(e) => setEntityType(e.target.value)}
              placeholder="student"
              data-testid="rule-entity-input"
              aria-invalid={fieldErrors['entityType'] ? true : undefined}
              aria-describedby={fieldErrors['entityType'] ? 'rule-entity-error' : undefined}
            />
            <FieldError id="rule-entity-error" message={fieldErrors['entityType']} />
          </div>
          <div className="space-y-2">
            <Label htmlFor="rule-event">Event</Label>
            <Select value={event} onValueChange={(v) => setEvent(v as NotificationRuleEvent)}>
              <SelectTrigger id="rule-event" data-testid="rule-event-select">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {EVENTS.map((ev) => (
                  <SelectItem key={ev} value={ev}>
                    {ev}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-2">
            <Label htmlFor="rule-template">Template</Label>
            {templates.length === 0 ? (
              <p className="text-sm text-muted-foreground">
                No templates yet. Create one via the API first.
              </p>
            ) : (
              <Select value={templateId} onValueChange={selectTemplate}>
                <SelectTrigger id="rule-template" data-testid="rule-template-select">
                  <SelectValue placeholder="Choose template" />
                </SelectTrigger>
                <SelectContent>
                  {templates.map((t) => (
                    <SelectItem key={t.id} value={t.id}>
                      {t.name} ({t.channel})
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            )}
            <FieldError id="rule-template-error" message={fieldErrors['templateId']} />
          </div>
          <fieldset className="space-y-2">
            <legend className="text-sm font-medium">Channels</legend>
            {CHANNELS.map((channel) => (
              <label key={channel} className="flex items-center gap-2 text-sm">
                <Checkbox
                  checked={channels.includes(channel)}
                  onCheckedChange={(checked) => toggleChannel(channel, checked === true)}
                  disabled={templateChannel !== null && channel !== templateChannel}
                  data-testid={`rule-channel-${channel}`}
                />
                {channel.replace('_', ' ')}
              </label>
            ))}
            <FieldError id="rule-channels-error" message={fieldErrors['channels']} />
          </fieldset>
          <Feedback state={feedback} />
        </div>
        <DialogFooter>
          <Button
            type="button"
            onClick={handleCreate}
            disabled={pending || templates.length === 0 || channels.length === 0}
            className="min-h-[44px]"
            data-testid="rule-create-submit"
          >
            {pending ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> : 'Create'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function RuleRowActions({ rule }: { rule: NotificationRule }) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [feedback, setFeedback] = useState<NotificationRulesActionState | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);

  const handleToggle = (checked: boolean) => {
    startTransition(async () => {
      const result = await toggleNotificationRuleAction(rule.id, checked);
      setFeedback(result);
      if (result.status === 'success') router.refresh();
    });
  };

  const handleDelete = () => {
    startTransition(async () => {
      const result = await deleteNotificationRuleAction(rule.id);
      setFeedback(result);
      if (result.status === 'success') {
        setConfirmDelete(false);
        router.refresh();
      }
    });
  };

  return (
    <div className="flex flex-col items-end gap-1">
      <div className="flex items-center gap-2">
        <Switch
          checked={rule.isActive}
          onCheckedChange={handleToggle}
          disabled={pending}
          aria-label={`${rule.isActive ? 'Pause' : 'Activate'} ${rule.name}`}
          data-testid={`rule-toggle-${rule.id}`}
          className="min-h-[24px] min-w-[44px]"
        />
        <Button
          type="button"
          variant="ghost"
          size="icon"
          onClick={() => setConfirmDelete(true)}
          disabled={pending}
          aria-label={`Delete ${rule.name}`}
          data-testid={`rule-delete-${rule.id}`}
          className="min-h-[44px] min-w-[44px]"
        >
          <Trash2 className="h-4 w-4" aria-hidden="true" />
        </Button>
      </div>
      <ConfirmActionDialog
        open={confirmDelete}
        onOpenChange={setConfirmDelete}
        title={`Delete rule “${rule.name}”?`}
        description="This notification rule will stop firing for future events. This cannot be undone from here."
        confirmLabel="Delete rule"
        destructive
        pending={pending}
        onConfirm={handleDelete}
        testId={`rule-delete-confirm-${rule.id}`}
      />
      <Feedback state={feedback} />
    </div>
  );
}

export function NotificationRulesTable({ rules }: { rules: NotificationRule[] }) {
  if (rules.length === 0) {
    return (
      <p className="py-8 text-center text-sm text-muted-foreground" role="status">
        No rules yet. Create your first event-driven delivery rule.
      </p>
    );
  }

  return (
    <Table aria-label="Notification rules">
      <TableHeader>
        <TableRow className="bg-muted/30 hover:bg-muted/30">
          <TableHead className="font-semibold">Rule</TableHead>
          <TableHead className="font-semibold">Trigger</TableHead>
          <TableHead className="font-semibold">Channels</TableHead>
          <TableHead className="text-end font-semibold">Actions</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {rules.map((rule) => (
          <TableRow key={rule.id} data-testid="notification-rule-row">
            <TableCell>
              <p className="font-medium">{rule.name}</p>
              <p className="text-xs text-muted-foreground">{rule.isActive ? 'Active' : 'Paused'}</p>
            </TableCell>
            <TableCell className="text-sm">
              {rule.entityType} · {rule.event}
            </TableCell>
            <TableCell className="text-sm">{rule.channels.join(', ')}</TableCell>
            <TableCell className="text-end">
              <RuleRowActions rule={rule} />
            </TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}
